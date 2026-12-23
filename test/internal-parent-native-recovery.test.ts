import './helpers/require-fenced-data-dir.js';
import {mkdtempSync,rmSync} from 'node:fs';import {join} from 'node:path';import {tmpdir} from 'node:os';
import {afterEach,it,expect,vi} from 'vitest';
import {SessionContractStore} from '../src/services/session-contract-store.js';
import {InternalParentWaitStore,InternalParentWaitCoordinator,type InternalWaitRequest} from '../src/core/internal-parent-wait.js';
import {probeInternalParentTerminal,probeInternalParentWake,notifyInternalParentReconciliation} from '../src/services/internal-parent-native-recovery.js';
const dirs:string[]=[],stores:SessionContractStore[]=[];afterEach(()=>{vi.restoreAllMocks();stores.splice(0).forEach(s=>s.close());dirs.splice(0).forEach(d=>rmSync(d,{recursive:true,force:true}));});
function fixture(){
 const dir=mkdtempSync(join(tmpdir(),'internal-native-recovery-'));dirs.push(dir);const contracts=new SessionContractStore(dir,'cli_parent');stores.push(contracts);
 const ref={appId:'cli_parent',sessionId:'original'},worker={workerId:'worker',generation:1};contracts.ensure(ref);contracts.bindWorker(ref,worker);
 const runtime=contracts.bindRuntime(ref,contracts.reserveRuntime(ref,worker,'binding'),worker,{backend:'pty',physicalId:'process',proof:'process_start',nativeSessionId:'native'});
 const request:InternalWaitRequest={parentTaskId:'parent',planRevision:1,turn:{larkAppId:ref.appId,sessionId:ref.sessionId,turnId:'original-turn',dispatchAttempt:1},origin:{chatId:'chat',rootMessageId:'root',sourceMessageId:'original-message',requesterOpenId:'human',authContextRef:'auth'},execution:{workerGeneration:1,nativeSessionId:'native',nativeTurnId:'native-turn',runtimeBindingId:'binding'}};
 const execution=contracts.admitExecution(ref,request.turn.turnId,1);contracts.bindQueuedExecution(ref,execution.ref,runtime.ref);contracts.apply(ref,{type:'execution_phase',execution:execution.ref,runtime:runtime.ref,phase:'accepted'});
 const waits=new InternalParentWaitStore(dir);waits.recordNativeAcceptance(request.turn,request.execution);waits.prepare(request);
 return{dir,contracts,ref,runtime,execution,request,waits};
}
it('restarts after stop write-ahead before interrupt; only exact running execution is stopped and proven terminal',async()=>{
 const f=fixture();const stop=vi.fn(async()=>{f.contracts.apply(f.ref,{type:'execution_terminal',execution:f.execution.ref,runtime:f.runtime.ref,status:'cancelled',evidence:'native_terminal'});return 'confirmed' as const;});
 const dispatch=vi.fn(async()=> 'unknown' as const);
 for(let i=0;i<100;i++){const waits=new InternalParentWaitStore(f.dir);await new InternalParentWaitCoordinator(waits,{interruptExactTurn:stop,probeTerminal:async r=>probeInternalParentTerminal(r,f.contracts,waits,1),sessionState:()=> 'idle',dispatchWake:dispatch,probeWake:async()=> 'unknown'}).recover();}
 expect(stop).toHaveBeenCalledTimes(1);expect(dispatch).not.toHaveBeenCalled();expect(f.waits.read(f.request.turn)?.phase).toBe('waiting');
});
it('an independent exact terminal receipt recovers even when the wait projection was not updated',()=>{
 const f=fixture();f.waits.recordNativeTerminal(f.request.turn,f.request.execution);
 const recovered=new InternalParentWaitStore(f.dir);expect(recovered.read(f.request.turn)?.terminalAt).toBeUndefined();expect(recovered.nativeTerminal(f.request.turn,f.request.execution)).toBe(true);
 expect(()=>recovered.nativeTerminal(f.request.turn,{...f.request.execution,nativeTurnId:'other'})).toThrow();
});
it('worker disappearance, observer loss and wrong binding never prove native terminal',()=>{
 const f=fixture(),record=f.waits.read(f.request.turn)!;expect(probeInternalParentTerminal(record,f.contracts,f.waits)).toBe('unknown');
 f.contracts.apply(f.ref,{type:'execution_terminal',execution:f.execution.ref,runtime:f.runtime.ref,status:'reconciling',evidence:'observer_loss'});
 expect(probeInternalParentTerminal(record,f.contracts,f.waits,1)).toBe('unknown');expect(probeInternalParentTerminal({...record,execution:{...record.execution,runtimeBindingId:'other'}},f.contracts,f.waits,1)).toBe('unknown');
});
it('claim-before-send restarts 100 times: independently absent admission permits one safe resend',async()=>{
 const f=fixture();f.waits.confirmTerminal(f.request.turn,f.request.execution);const wake=f.waits.queueWake(f.request.turn,'join').wake!;
 const target={appId:'cli_parent',sessionId:'cold'};f.contracts.ensure(target);
 f.waits.claimWake(f.request.turn,wake.stableTurnId,Date.now(),{sessionId:'cold',workerGeneration:2,dispatchAttempt:1,bootId:'old'});
 const dispatch=vi.fn(async(r:any,c:any)=>{if(!c.beforeDispatch({sessionId:'cold',workerGeneration:2,dispatchAttempt:1,bootId:'new'}))return 'refused';
  f.waits.recordNativeAcceptance({larkAppId:'cli_parent',sessionId:'cold',turnId:wake.stableTurnId,dispatchAttempt:1},{workerGeneration:2,nativeSessionId:'cold-native',nativeTurnId:'cold-turn',runtimeBindingId:'cold-binding'});return 'unknown';});
 for(let i=0;i<100;i++){const waits=new InternalParentWaitStore(f.dir);await new InternalParentWaitCoordinator(waits,{interruptExactTurn:async()=> 'unknown',probeTerminal:async()=> 'unknown',sessionState:()=> 'gone',dispatchWake:dispatch,probeWake:async r=>probeInternalParentWake(r,waits,f.contracts,'new',true)}).recover();}
 expect(dispatch).toHaveBeenCalledTimes(1);expect(f.waits.read(f.request.turn)).toMatchObject({phase:'resumed',wake:{execution:{sessionId:'cold',workerGeneration:2,dispatchAttempt:1}}});
});
it('admitted but unknown send never replays; 100 restarts expose persistent reconciliation without model calls',async()=>{
 const f=fixture();f.waits.confirmTerminal(f.request.turn,f.request.execution);const wake=f.waits.queueWake(f.request.turn,'join').wake!;
 const target={appId:'cli_parent',sessionId:'cold'};f.contracts.ensure(target);f.contracts.admitExecution(target,wake.stableTurnId,1);
 f.waits.claimWake(f.request.turn,wake.stableTurnId,Date.now(),{sessionId:'cold',workerGeneration:2,dispatchAttempt:1,bootId:'old'});
 const dispatch=vi.fn(async()=> 'unknown' as const);
 for(let i=0;i<100;i++){const waits=new InternalParentWaitStore(f.dir);await new InternalParentWaitCoordinator(waits,{interruptExactTurn:async()=> 'unknown',probeTerminal:async()=> 'unknown',sessionState:()=> 'gone',dispatchWake:dispatch,probeWake:async r=>probeInternalParentWake(r,waits,f.contracts,'new',true)}).recover();}
 expect(dispatch).not.toHaveBeenCalled();expect(f.waits.read(f.request.turn)).toMatchObject({phase:'issuing',reconciliation:{stage:'wake',reason:'native_input_acceptance_unproven'}});
});
it('same live boot and incomplete restoration cannot use absence as refusal',()=>{
 const f=fixture();f.waits.confirmTerminal(f.request.turn,f.request.execution);const wake=f.waits.queueWake(f.request.turn,'join').wake!;
 f.contracts.ensure({appId:'cli_parent',sessionId:'cold'});f.waits.claimWake(f.request.turn,wake.stableTurnId,Date.now(),{sessionId:'cold',workerGeneration:2,dispatchAttempt:1,bootId:'old'});
 const record=f.waits.read(f.request.turn)!;expect(probeInternalParentWake(record,f.waits,f.contracts,'old',true)).toBe('unknown');expect(probeInternalParentWake(record,f.waits,f.contracts,'new',false)).toBe('unknown');
});

it('100 recovery scans send one ordinary exception notice without discharging original delivery',async()=>{
 const f=fixture();f.waits.markReconciliation(f.request.turn,'stop','native_terminal_unproven');const send=vi.fn(async()=> 'notice-message');
 for(let i=0;i<100;i++)await notifyInternalParentReconciliation(f.dir,new InternalParentWaitStore(f.dir).read(f.request.turn)!,send);
 expect(send).toHaveBeenCalledTimes(1);expect(f.waits.ownsDelivery(f.request.turn)).toBe(true);expect(f.waits.read(f.request.turn)?.delivery).toBeUndefined();
});
it('wait projections alone never become independent native evidence',()=>{
 const f=fixture(),record=f.waits.read(f.request.turn)!;
 expect(probeInternalParentTerminal({...record,terminalAt:1},f.contracts,f.waits)).toBe('unknown');
 expect(probeInternalParentWake({...record,phase:'resumed',wake:{intentId:'join',stableTurnId:'trg_runas_internal_fake',acceptedAt:1}},f.waits,f.contracts,'boot',true)).toBe('unknown');
});
it('a receipt for another cold worker, attempt or session cannot settle a frozen dispatch',()=>{
 const f=fixture();f.waits.confirmTerminal(f.request.turn,f.request.execution);const wake=f.waits.queueWake(f.request.turn,'join').wake!;
 f.waits.claimWake(f.request.turn,wake.stableTurnId,Date.now(),{sessionId:'cold',workerGeneration:2,dispatchAttempt:1,bootId:'old'});
 for(const execution of [{sessionId:'cold',workerGeneration:3,dispatchAttempt:1},{sessionId:'other',workerGeneration:2,dispatchAttempt:1},{sessionId:'cold',workerGeneration:2,dispatchAttempt:2}])
  expect(()=>f.waits.recordWakeAcceptance(f.request.turn,wake.stableTurnId,execution)).toThrow('wake acceptance dispatch mismatch');
 expect(f.waits.read(f.request.turn)?.phase).toBe('issuing');
});

it('wrong native turn within the same host turn/session/worker/binding cannot borrow its terminal',()=>{
 const f=fixture();f.contracts.apply(f.ref,{type:'execution_terminal',execution:f.execution.ref,runtime:f.runtime.ref,status:'cancelled',evidence:'native_terminal'});
 const record=f.waits.read(f.request.turn)!;expect(probeInternalParentTerminal(record,f.contracts,f.waits)).toBe('confirmed');
 expect(probeInternalParentTerminal({...record,execution:{...record.execution,nativeTurnId:'another-native-turn'}},f.contracts,f.waits)).toBe('unknown');
});

it('unknown exact stops back off across restart instead of interrupting on every scan',async()=>{
 const f=fixture();let now=100_000;vi.spyOn(Date,'now').mockImplementation(()=>now);
 const stop=vi.fn(async()=> 'unknown' as const);
 const recover=async()=>{const waits=new InternalParentWaitStore(f.dir);await new InternalParentWaitCoordinator(waits,{interruptExactTurn:stop,
  probeTerminal:async r=>probeInternalParentTerminal(r,f.contracts,waits,1),sessionState:()=> 'idle',dispatchWake:async()=> 'unknown',probeWake:async()=> 'unknown'}).recover();};
 for(let i=0;i<100;i++)await recover();expect(stop).toHaveBeenCalledTimes(1);
 now+=30_000;await recover();expect(stop).toHaveBeenCalledTimes(2);
 now+=30_000;await recover();expect(stop).toHaveBeenCalledTimes(2);
 now+=30_000;await recover();expect(stop).toHaveBeenCalledTimes(3);
 expect(f.waits.read(f.request.turn)?.reconciliation?.reason).toBe('native_terminal_unproven');
});

it('primary snapshots cannot prove absence, while a positive native receipt still restores the exact cold execution',()=>{
 const f=fixture();f.waits.confirmTerminal(f.request.turn,f.request.execution);const wake=f.waits.queueWake(f.request.turn,'join').wake!;
 f.contracts.ensure({appId:'cli_parent',sessionId:'cold'});f.waits.claimWake(f.request.turn,wake.stableTurnId,Date.now(),{sessionId:'cold',workerGeneration:2,dispatchAttempt:1,bootId:'old'});
 expect(probeInternalParentWake(f.waits.read(f.request.turn)!,f.waits,f.contracts,'new',true,false)).toBe('unknown');
 expect(f.waits.read(f.request.turn)?.reconciliation?.reason).toBe('primary_admission_absence_unproven');
 f.waits.recordNativeAcceptance({larkAppId:'cli_parent',sessionId:'cold',turnId:wake.stableTurnId,dispatchAttempt:1},{workerGeneration:2,nativeSessionId:'cold-native',nativeTurnId:'cold-turn',runtimeBindingId:'cold-binding'});
 expect(probeInternalParentWake(f.waits.read(f.request.turn)!,f.waits,f.contracts,'new',true,false)).toBe('accepted');
 expect(f.waits.read(f.request.turn)?.reconciliation).toBeUndefined();
});
