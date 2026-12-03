import { join } from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { deriveDingtalkConnectionState, type DingtalkConnectionFacts } from '../src/dashboard/dingtalk/connection-state.js';
import { DingtalkDashboardManager } from '../src/dashboard/dingtalk/manager.js';
import { DingtalkDashboardConfig } from '../src/dashboard/dingtalk/config.js';
import { dingtalkConfigId } from '../src/im/dingtalk/config/discovery.js';
import { setDingtalkDesiredState } from '../src/im/dingtalk/config/fleet-desired-state.js';
import { dingtalkFleetMemberName } from '../src/im/dingtalk/contract/fleet-member.js';
import { dingtalkRestartSettingsFingerprint } from '../src/im/dingtalk/contract/runtime-config.js';
import { writeDingtalkRuntime, type DingtalkRuntimeRecord } from '../src/im/dingtalk/config/runtime.js';
import { dingtalkOperationLeasePath, observeDingtalkOperationLease, readDingtalkOperationLease } from '../src/im/dingtalk/config/operation-lease.js';
import { fleetProcessIdentityRuntime, type FleetProcessIdentityRuntime } from '../src/core/fleet-process-identity.js';
import type { FleetState, FleetProcState } from '../src/core/fleet-supervisor-policy.js';
import { runDingtalkLifecycleCli, type DingtalkLifecycleHooks, type DingtalkLifecycleOutcome } from '../src/dashboard/dingtalk/lifecycle-cli.js';
import { dingtalkRuntimeFixture } from './helpers/dingtalk-runtime-config.js';
import { deferred, flushDingtalk } from './helpers/dingtalk.js';

const host={inSandbox:false,hostProcessesHidden:false};
const id='a'.repeat(64), hash='b'.repeat(64);
const member=(configId=id):FleetProcState=>({name:dingtalkFleetMemberName(configId),appId:'',pid:500,
  processStart:'gateway-birth',generation:1,status:'online',restarts:0,lastExitCode:null,startedAt:new Date().toISOString()});
function record(configId=id):DingtalkRuntimeRecord{
  return {version:1,configId,pid:500,processStart:'gateway-birth',pidNamespace:'ns',
    supervised:true,phase:'connected',updatedAt:new Date(Date.now()-3600_000).toISOString(),settingsFingerprint:hash};
}
function facts():DingtalkConnectionFacts{
  return {id,sandbox:host,desired:{status:'ok',value:'running'},supervisor:'live',
    member:{row:member(),process:'exact'},runtime:{status:'ok',record:record(),process:'exact'},
    lock:'unverifiable',settingsFingerprint:hash};
}
const processes:FleetProcessIdentityRuntime={
  readIdentity:pid=>pid===400?'supervisor-birth':pid===500?'gateway-birth':undefined,
  readCommandLine:pid=>pid===400?'bun __supervisor':pid===500?'bun cli.js dingtalk --config fixture':undefined,
  readPidNamespace:()=> 'ns',pidExists:pid=>pid===400||pid===500,
};
const fleet=(configId:string):FleetState=>({
  supervisorPid:400,supervisorStartedAt:new Date().toISOString(),supervisorProcessStart:'supervisor-birth',
  supervisorPidNamespace:'ns',supervisorEntry:'supervisor',supervisorCommand:'bun __supervisor',procs:[member(configId)],
});

describe('DingTalk connection evidence, not heartbeat guesses',()=>{
  it('keeps an hour-old transition record connected when birth identity matches',()=>{
    expect(deriveDingtalkConnectionState(facts())).toMatchObject({
      gateway:'running',connection:'connected',ownership:'fleet',restartState:'none',canStop:true,canRestart:true,
    });
  });
  it('keeps stop but refuses restart for a live supervised gateway without a live supervisor',()=>{
    const evidence=facts();
    evidence.supervisor='down';
    expect(deriveDingtalkConnectionState(evidence)).toMatchObject({
      gateway:'running',connection:'connected',ownership:'fleet',canStart:false,canStop:true,canRestart:false,
    });
  });
  it.each(['hidden','bad-runtime','bad-supervisor','bad-member','wrong-id','different-generation'])('fails unknown for %s evidence',kind=>{
    const f=facts();
    if(kind==='hidden')f.sandbox={inSandbox:true,hostProcessesHidden:true};
    if(kind==='bad-runtime')f.runtime={status:'unavailable'};
    if(kind==='bad-supervisor')f.supervisor='unverifiable';
    if(kind==='bad-member')f.member!.process='unverifiable';
    if(kind==='wrong-id'&&f.runtime.status==='ok')f.runtime.record!.configId='c'.repeat(64);
    if(kind==='different-generation')f.member!.row.pid=501;
    expect(deriveDingtalkConnectionState(f)).toMatchObject({
      gateway:'unknown',connection:'unknown',ownership:'unknown',restartState:'unknown',canStart:false,canStop:false,canRestart:false,
    });
  });
  it('does not use an old runtime generation to claim a newly started member is connected',()=>{
    const f=facts();if(f.runtime.status==='ok')f.runtime.process='stale';
    expect(deriveDingtalkConnectionState(f)).toMatchObject({gateway:'starting',connection:'unknown',restartState:'unknown',notice:'no_connection_evidence'});
  });
  it.each(['failed','stopped'] as const)('does not treat a terminal %s record as active settings proof before its process exits',phase=>{
    const f=facts();
    if(f.runtime.status==='ok')f.runtime.record!.phase=phase;
    expect(deriveDingtalkConnectionState(f)).toMatchObject({connection:'unknown',restartState:'unknown'});
  });
  it('refuses control of external foreground or lock owners',()=>{
    const f=facts();f.member=undefined;if(f.runtime.status==='ok')f.runtime.record!.supervised=false;
    expect(deriveDingtalkConnectionState(f)).toMatchObject({ownership:'external',connection:'connected',canStart:false,canStop:false,canRestart:false});
    f.runtime={status:'ok',process:'stale'};f.lock='exact';
    expect(deriveDingtalkConnectionState(f)).toMatchObject({ownership:'external',connection:'unknown',canStart:false});
  });
  it('requires both confirmed absence and readable intent before reporting stopped',()=>{
    const f=facts();f.member=undefined;f.runtime={status:'ok',process:'stale'};
    expect(deriveDingtalkConnectionState(f).gateway).toBe('unknown');
    f.lock='stale';f.desired={status:'unavailable'};
    expect(deriveDingtalkConnectionState(f)).toMatchObject({gateway:'unknown',notice:'desired_state_unavailable'});
    f.desired={status:'ok',value:'stopped'};
    expect(deriveDingtalkConnectionState(f)).toMatchObject({gateway:'stopped',restartState:'none',canStart:true,canStop:false});
    f.sandbox={inSandbox:true,hostProcessesHidden:false};
    expect(deriveDingtalkConnectionState(f)).toMatchObject({gateway:'unknown',restartState:'unknown',canStart:false});
  });
  it('retains failed-generation reason and exit 78 for diagnosis without claiming it is live',()=>{
    const f=facts();f.lock='stale';f.member!.row={...member(),pid:0,status:'errored',lastExitCode:78};f.member!.process='stale';
    f.runtime={status:'ok',record:{...record(),phase:'failed',reason:'configuration_or_state_unavailable'},process:'stale'};
    expect(deriveDingtalkConnectionState(f)).toMatchObject({
      gateway:'stopped',connection:'disconnected',lastRuntimeReason:'configuration_or_state_unavailable',
      notRunning:{cause:'errored',exitCode:78},canStart:true,
    });
    f.runtime.record!.reason='private_secret_that_must_not_escape';
    expect(deriveDingtalkConnectionState(f).lastRuntimeReason).toBeUndefined();
  });
  it('derives restart solely from the attested running fingerprint, including old records',()=>{
    const f=facts();f.settingsFingerprint='c'.repeat(64);
    expect(deriveDingtalkConnectionState(f).restartState).toBe('required');
    f.member!.row.configHash='irrelevant-hot-only-raw-change';
    expect(deriveDingtalkConnectionState(f).restartState).toBe('required');
    f.settingsFingerprint=hash;
    expect(deriveDingtalkConnectionState(f).restartState).toBe('none');
    if(f.runtime.status==='ok')delete f.runtime.record!.settingsFingerprint;
    expect(deriveDingtalkConnectionState(f).restartState).toBe('unknown');
  });
});

describe('DingTalk Dashboard manager with real private state',()=>{
  it('never probes host PIDs or fleet in a hidden namespace',async()=>{
    const f=await dingtalkRuntimeFixture();let probes=0;
    const denied=()=>{probes++;throw new Error('unexpected process probe');};
    try{
      writeDingtalkRuntime(join(f.botRoot,'runtime.json'),record(dingtalkConfigId(f.file)),f.root);
      const manager=new DingtalkDashboardManager({root:f.root,
        sandbox:()=>({inSandbox:true,hostProcessesHidden:true}),fleet:denied,
        runtime:{readIdentity:denied,readCommandLine:denied,readPidNamespace:denied,pidExists:denied}});
      expect(manager.list()[0]).toMatchObject({gateway:'unknown',connection:'unknown',canStart:false,restartState:'unknown'});
      expect(probes).toBe(0);
      expect(()=>manager.begin('start',dingtalkConfigId(f.file))).toThrow('dingtalk_host_required');
    }finally{f.cleanup();}
  });
  it('keeps existing restart debt after a later hot-only PATCH',async()=>{
    const f=await dingtalkRuntimeFixture(),configId=dingtalkConfigId(f.file);
    try{
      writeDingtalkRuntime(join(f.botRoot,'runtime.json'),{...record(configId),
        settingsFingerprint:dingtalkRestartSettingsFingerprint(f.config)},f.root);
      const manager=new DingtalkDashboardManager({root:f.root,sandbox:()=>host,runtime:processes,fleet:()=>fleet(configId)});
      const configuration=new DingtalkDashboardConfig({root:f.root});
      expect(manager.connection(configId)?.restartState).toBe('none');
      await configuration.patch(configId,{revision:configuration.get(configId).revision,model:'another-model'});
      expect(manager.connection(configId)?.restartState).toBe('required');
      const hot=await configuration.patch(configId,{revision:configuration.get(configId).revision,displayName:'Changed name'});
      expect(hot.restartFieldsChanged).toBe(false);
      expect(manager.connection(configId)?.restartState).toBe('required');
    }finally{f.cleanup();}
  });
  it('retains invalid configuration as a diagnostic row',async()=>{
    const f=await dingtalkRuntimeFixture();
    try{
      writeFileSync(f.file,'{private-corrupt-content');
      const manager=new DingtalkDashboardManager({root:f.root,sandbox:()=>host,fleet:()=>null});
      expect(manager.list()[0]).toMatchObject({configuration:'invalid',gateway:'unknown',canStart:false});
      expect(/[一-鿿]/.test(manager.list()[0].label)).toBe(false);
      expect(JSON.stringify(manager.list())).not.toContain('private-corrupt-content');
    }finally{f.cleanup();}
  });
  it('holds single-flight after timeout, settles only the actual lifetime, and never retries',async()=>{
    const f=await dingtalkRuntimeFixture(),configId=dingtalkConfigId(f.file),lifetime=deferred<DingtalkLifecycleOutcome>();
    let hooks:DingtalkLifecycleHooks|undefined,calls=0,time=100;
    try{
      const manager=new DingtalkDashboardManager({root:f.root,sandbox:()=>host,fleet:()=>null,now:()=>time,
        runLifecycle:(_action,_id,h)=>{calls++;hooks=h;return lifetime.promise;}});
      expect(manager.begin('start',configId).operation?.state).toBe('running');
      expect(()=>manager.begin('restart',configId)).toThrow('dingtalk_operation_in_progress');
      time=200;hooks!.onUnconfirmed();await flushDingtalk();
      expect(manager.connection(configId)).toMatchObject({operation:{state:'unconfirmed',timedOutAt:200},canStart:false});
      expect(()=>manager.begin('stop',configId)).toThrow('dingtalk_operation_in_progress');
      expect(calls).toBe(1);
      lifetime.resolve({ok:true,message:'done'});await flushDingtalk();
      expect(manager.connection(configId)?.operation).toBeUndefined();
      expect(manager.connection(configId)?.lastFailure).toBeUndefined();
      expect(calls).toBe(1);
    }finally{lifetime.resolve({ok:true,message:'cleanup'});f.cleanup();}
  });
  it.each(['fleet_down','cli_unavailable'])('releases completed/spawn-failed operations and treats %s correctly',async reason=>{
    const f=await dingtalkRuntimeFixture(),configId=dingtalkConfigId(f.file);
    try{
      const manager=new DingtalkDashboardManager({root:f.root,sandbox:()=>host,fleet:()=>null,
        runLifecycle:async()=>({ok:false,reason,message:'raw message is not forwarded'})});
      manager.begin('start',configId);await flushDingtalk();
      expect(manager.connection(configId)?.operation).toBeUndefined();
      expect(Boolean(manager.connection(configId)?.lastFailure)).toBe(reason!=='fleet_down');
      expect(()=>manager.begin('start',configId)).not.toThrow();
      await flushDingtalk();
    }finally{f.cleanup();}
  });
  it.each(['connected','fleet_down','unverifiable'] as const)('settles a restart refused by the fleet with %s evidence',async evidence=>{
    const fixture=await dingtalkRuntimeFixture(),configId=dingtalkConfigId(fixture.file);
    const lifetime=deferred<DingtalkLifecycleOutcome>();
    let snapshot:FleetState|null|undefined=fleet(configId), calls=0;
    try{
      await setDingtalkDesiredState(configId,'running',fixture.root);
      const manager=new DingtalkDashboardManager({root:fixture.root,sandbox:()=>host,runtime:processes,fleet:()=>snapshot,
        runLifecycle:()=>{calls++;return lifetime.promise;}});
      expect(manager.begin('restart',configId).operation?.state).toBe('running');
      snapshot=evidence==='fleet_down'?null:evidence==='unverifiable'?undefined:snapshot;
      lifetime.resolve({ok:false,reason:'fleet_down',message:'private CLI output'});await flushDingtalk();
      const row=manager.connection(configId)!;
      expect(row.operation).toBeUndefined();
      if(evidence==='fleet_down'){
        expect(row.notRunning?.cause).toBe('fleet_down');expect(row.lastFailure).toBeUndefined();
      }else{
        expect(row.lastFailure).toMatchObject({action:'restart',reason:'fleet_down'});
        expect(JSON.stringify(row.lastFailure)).not.toContain('private CLI output');
      }
      expect(calls).toBe(1);
    }finally{lifetime.resolve({ok:true,message:'cleanup'});fixture.cleanup();}
  });
  it('enforces single-flight across separate manager instances and across a restarted Dashboard with a live CLI child',async()=>{
    const f=await dingtalkRuntimeFixture(),configId=dingtalkConfigId(f.file);
    const lifetime=deferred<DingtalkLifecycleOutcome>();
    let calls=0;
    const child=spawn(process.execPath,['-e','console.log("ready");process.on("SIGTERM",()=>process.exit(0));setInterval(()=>{},1000)'],{
      stdio:['ignore','pipe','ignore'],
    });
    try{
      await new Promise<void>((done,fail)=>{
        child.stdout!.once('data',()=>done());
        child.once('exit',()=>fail(new Error('child exited early')));
      });
      // 1. Two manager instances sharing the same private root cannot both admit a lifecycle operation.
      const first=new DingtalkDashboardManager({root:f.root,sandbox:()=>host,fleet:()=>null,
        runLifecycle:(_action,_id,hooks)=>{calls++;hooks.onSpawn?.(child.pid!);return lifetime.promise;}});
      const second=new DingtalkDashboardManager({root:f.root,sandbox:()=>host,fleet:()=>null,
        runLifecycle:async()=>{calls++;return {ok:true,message:'second'};}});
      expect(first.begin('start',configId).operation?.state).toBe('running');
      expect(second.connection(configId)).toMatchObject({operation:{action:'start',state:'running'},canStart:false});
      expect(()=>second.begin('start',configId)).toThrow('dingtalk_operation_in_progress');
      expect(calls).toBe(1);

      // 2. Simulate Dashboard process death while the spawned CLI child is still running:
      // a fresh manager observes the live child lease as unconfirmed and refuses overlapping admission.
      const leaseFile=dingtalkOperationLeasePath(f.botRoot);
      const lease=readDingtalkOperationLease(leaseFile,f.root)!;
      expect(lease.child?.pid).toBe(child.pid);
      writeFileSync(leaseFile,JSON.stringify({
        ...lease,owner:{pid:999_999,processStart:'dead-dashboard-birth'},
      }),{mode:0o600});
      const restarted=new DingtalkDashboardManager({root:f.root,sandbox:()=>host,fleet:()=>null,
        runLifecycle:async()=>{calls++;return {ok:true,message:'restarted'};}});
      expect(restarted.connection(configId)).toMatchObject({operation:{action:'start',state:'unconfirmed'},canStart:false});
      expect(()=>restarted.begin('start',configId)).toThrow('dingtalk_operation_in_progress');
      expect(calls).toBe(1);

      // 3. Once the orphaned CLI child actually exits, the stale lease is reclaimed and new operations proceed.
      child.kill('SIGKILL');
      await once(child,'exit');
      expect(restarted.connection(configId)?.operation).toBeUndefined();
      expect(restarted.begin('start',configId).operation?.state).toBe('running');
      await flushDingtalk();
      expect(calls).toBe(2);

      // 4. A corrupt lease file fails closed and is preserved rather than deleted.
      writeFileSync(leaseFile,'{corrupt-lease',{mode:0o600});
      expect(restarted.connection(configId)?.canStart).toBe(false);
      expect(()=>restarted.begin('start',configId)).toThrow('dingtalk_operation_in_progress');
      expect(readFileSync(leaseFile,'utf8')).toBe('{corrupt-lease');
      expect(calls).toBe(2);
    }finally{
      lifetime.resolve({ok:true,message:'cleanup'});
      if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await once(child,'exit');}
      f.cleanup();
    }
  });
  it('strips previous lastFailure from the 202 begin response and clears fingerprintless failures after observation recovers',async()=>{
    const f=await dingtalkRuntimeFixture(),configId=dingtalkConfigId(f.file);
    let failObservation=false;
    const lifetime=deferred<DingtalkLifecycleOutcome>();
    let runCount=0;
    try{
      const manager=new DingtalkDashboardManager({
        root:f.root,sandbox:()=>host,
        fleet:()=>{if(failObservation)throw new Error('transient_fleet_read_error');return null;},
        runLifecycle:()=>{
          runCount++;
          if(runCount===1)return Promise.resolve({ok:false,reason:'cli_failed',message:'first failed'});
          return lifetime.promise;
        },
      });
      // First operation fails while observation throws during settlement -> stored with no fingerprint.
      failObservation=false;
      const firstAccepted=manager.begin('start',configId);
      expect(firstAccepted.operation?.state).toBe('running');
      failObservation=true;
      await flushDingtalk();
      // Observation recovers: failure is visible on the first recovered read (establishing baseline),
      // then clears as soon as configuration changes.
      failObservation=false;
      expect(manager.connection(configId)?.lastFailure).toMatchObject({action:'start',reason:'cli_failed'});
      const configuration=new DingtalkDashboardConfig({root:f.root});
      await configuration.patch(configId,{revision:configuration.get(configId).revision,displayName:'Recovered Label'});
      const afterEdit=manager.connection(configId)!;
      expect(afterEdit.label).toBe('Recovered Label');
      expect(afterEdit.lastFailure).toBeUndefined();

      // Trigger another failure and verify the immediate 202 begin() response does NOT carry stale lastFailure.
      runCount=0;
      manager.begin('start',configId);
      await flushDingtalk();
      expect(manager.connection(configId)?.lastFailure).toMatchObject({action:'start',reason:'cli_failed'});
      const secondAccepted=manager.begin('start',configId);
      expect(secondAccepted.operation?.state).toBe('running');
      expect(secondAccepted.lastFailure).toBeUndefined();
      expect('lastFailure' in secondAccepted).toBe(false);
    }finally{
      lifetime.resolve({ok:true,message:'cleanup'});
      f.cleanup();
    }
  });
  it('fails closed when child birth identity is unreadable or lease write fails during onSpawn/onUnconfirmed',async()=>{
    const f=await dingtalkRuntimeFixture(),configId=dingtalkConfigId(f.file);
    const leaseFile=dingtalkOperationLeasePath(f.botRoot);
    const child1=spawn(process.execPath,['-e','console.log("ready");process.on("SIGTERM",()=>process.exit(0));setInterval(()=>{},1000)'],{
      stdio:['ignore','pipe','ignore'],
    });
    let child2:ChildProcess|undefined;
    try{
      await new Promise<void>((done,fail)=>{
        child1.stdout!.once('data',()=>done());
        child1.once('exit',()=>fail(new Error('child1 exited early')));
      });
      // 1. Identity read failure for spawned child must NOT degrade to stale after owner dies.
      const blindChildRuntime:FleetProcessIdentityRuntime={
        readIdentity:pid=>pid===child1.pid?undefined:fleetProcessIdentityRuntime.readIdentity(pid),
        readCommandLine:pid=>fleetProcessIdentityRuntime.readCommandLine(pid),
        readPidNamespace:pid=>fleetProcessIdentityRuntime.readPidNamespace(pid),
        pidExists:pid=>fleetProcessIdentityRuntime.pidExists(pid),
      };
      const lifetime1=deferred<DingtalkLifecycleOutcome>();
      let calls=0;
      const mgr1=new DingtalkDashboardManager({root:f.root,sandbox:()=>host,fleet:()=>null,runtime:blindChildRuntime,
        runLifecycle:(_action,_id,hooks)=>{calls++;hooks.onSpawn?.(child1.pid!);return lifetime1.promise;}});
      expect(mgr1.begin('start',configId).operation?.state).toBe('unconfirmed');
      expect(mgr1.connection(configId)).toMatchObject({operation:{state:'unconfirmed'},canStart:false});
      const lease1=readDingtalkOperationLease(leaseFile,f.root)!;
      expect(lease1.child).toEqual({pid:child1.pid,unverifiable:true});
      // Simulate owner Dashboard death while child1 is still alive.
      writeFileSync(leaseFile,JSON.stringify({...lease1,owner:{pid:999_999,processStart:'dead-owner'}}),{mode:0o600});
      expect(observeDingtalkOperationLease(leaseFile,f.root,blindChildRuntime).status).toBe('unverifiable');
      const mgrAfterDeath=new DingtalkDashboardManager({root:f.root,sandbox:()=>host,fleet:()=>null,runtime:blindChildRuntime,
        runLifecycle:async()=>{calls++;return {ok:true,message:'should-not-run'};}});
      expect(mgrAfterDeath.connection(configId)).toMatchObject({operation:{state:'unconfirmed'},canStart:false});
      expect(()=>mgrAfterDeath.begin('start',configId)).toThrow('dingtalk_operation_in_progress');
      expect(calls).toBe(1);
      lifetime1.resolve({ok:true,message:'cleanup'});
      await flushDingtalk();
      // Remove simulated dead-owner unverifiable lease before testing real spawn write failure.
      writeFileSync(leaseFile,JSON.stringify({
        ...lease1,owner:{pid:999_999,processStart:'dead-owner'},
        child:{pid:child1.pid!,processStart:fleetProcessIdentityRuntime.readIdentity(child1.pid!)!},
      }),{mode:0o600});
      child1.kill('SIGKILL');
      await once(child1,'exit');
      expect(observeDingtalkOperationLease(leaseFile,f.root).status).toBe('stale');

      // 2. Lease write failure during real runDingtalkLifecycleCli onSpawn & onUnconfirmed
      // must keep observing the live child, preserve the lease, and block a second manager.
      let secondCalls=0;
      let fireTimeout:(()=>void)|undefined;
      const mgr2=new DingtalkDashboardManager({
        root:f.root,sandbox:()=>host,fleet:()=>null,
        runLifecycle:(action,id,hooks,root)=>runDingtalkLifecycleCli(action,id,hooks,{
          root,
          observeTimeout:(_ms,fire)=>{fireTimeout=fire;return ()=>{};},
          spawn:()=>{
            child2=spawn(process.execPath,['-e','process.on("SIGTERM",()=>{process.stdout.write(JSON.stringify({ok:true,message:"done"})+"\\n");process.exit(0);});setInterval(()=>{},1000)'],{
              stdio:['ignore','pipe','pipe'],
            });
            // Make botRoot read-only right before lifecycle-cli invokes hooks.onSpawn(child.pid).
            chmodSync(f.botRoot,0o500);
            return child2;
          },
        }),
      });
      const accepted=mgr2.begin('start',configId);
      chmodSync(f.botRoot,0o700);
      expect(accepted.operation?.state).toBe('unconfirmed');
      await flushDingtalk();
      expect(existsSync(leaseFile)).toBe(true);
      expect(mgr2.connection(configId)).toMatchObject({operation:{state:'unconfirmed'},canStart:false});

      // onUnconfirmed write failure must also not throw or release the operation.
      chmodSync(f.botRoot,0o500);
      expect(()=>fireTimeout?.()).not.toThrow();
      chmodSync(f.botRoot,0o700);
      expect(existsSync(leaseFile)).toBe(true);

      const other=new DingtalkDashboardManager({root:f.root,sandbox:()=>host,fleet:()=>null,
        runLifecycle:async()=>{secondCalls++;return {ok:true,message:'should-not-run'};}});
      expect(()=>other.begin('start',configId)).toThrow('dingtalk_operation_in_progress');
      expect(secondCalls).toBe(0);

      // Even if owner dies before child was ever persisted on disk, fail closed (unverifiable, not stale).
      const lease2=readDingtalkOperationLease(leaseFile,f.root)!;
      expect(lease2.child).toBeUndefined();
      writeFileSync(leaseFile,JSON.stringify({...lease2,owner:{pid:999_999,processStart:'dead-owner'}}),{mode:0o600});
      expect(observeDingtalkOperationLease(leaseFile,f.root).status).toBe('unverifiable');
      expect(()=>other.begin('start',configId)).toThrow('dingtalk_operation_in_progress');
      expect(secondCalls).toBe(0);

      // Restore lease2 owner so real child2 close settles cleanly and releases the lease.
      // The lifecycle bridge settles (and the manager releases the lease) on the child's
      // 'close' event, which fires after stdio drains and later than 'exit'; wait for
      // 'close' registered before signalling to avoid a racing release assertion.
      writeFileSync(leaseFile,JSON.stringify(lease2),{mode:0o600});
      const child2Closed = once(child2!,'close');
      child2!.kill('SIGTERM');
      await child2Closed;
      await flushDingtalk();
      expect(existsSync(leaseFile)).toBe(false);
      expect(mgr2.connection(configId)?.operation).toBeUndefined();
    }finally{
      try{chmodSync(f.botRoot,0o700);}catch{}
      if(child1.exitCode===null&&child1.signalCode===null){child1.kill('SIGKILL');await once(child1,'exit');}
      if(child2&&child2.exitCode===null&&child2.signalCode===null){child2.kill('SIGKILL');await once(child2,'exit');}
      f.cleanup();
    }
  });
});
