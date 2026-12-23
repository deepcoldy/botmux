import './helpers/require-fenced-data-dir.js';
import {mkdtempSync,rmSync,readdirSync,readFileSync} from 'node:fs';import {join} from 'node:path';import {tmpdir} from 'node:os';
import {afterEach,it,expect,vi} from 'vitest';
import {InternalParentWaitStore,InternalParentWaitCoordinator,type InternalWaitRequest} from '../src/core/internal-parent-wait.js';
import {InternalTaskRuntimeStore} from '../src/core/internal-task-runtime-store.js';
import {recoverInternalParentWakeActions} from '../src/services/internal-parent-recovery.js';
const dirs:string[]=[];afterEach(()=>dirs.splice(0).forEach(d=>rmSync(d,{recursive:true,force:true})));
function fixture(){const dir=mkdtempSync(join(tmpdir(),'parent-wake-owner-'));dirs.push(dir);const runtime=new InternalTaskRuntimeStore(dir,'main'),store=new InternalParentWaitStore(dir);
 const contract={taskId:'a',operationId:'operation',dependencies:[],inputDigest:'input',contractDigest:'contract',producerId:'worker'};
 const request:InternalWaitRequest={parentTaskId:'parent',planRevision:1,turn:{larkAppId:'main',sessionId:'source',turnId:'first',dispatchAttempt:1},origin:{chatId:'chat',rootMessageId:'root',sourceMessageId:'original',requesterOpenId:'human',authContextRef:'auth'},execution:{workerGeneration:1,nativeSessionId:'native',nativeTurnId:'native-first',runtimeBindingId:'binding'}};
 const submissions:string[]=[];
 const nativeDispatch=vi.fn(async(r:any,c:any)=>{if(!c.beforeDispatch({sessionId:'cold',workerGeneration:2,dispatchAttempt:1,bootId:'boot'}))return 'refused';submissions.push(c.stableTurnId);return 'accepted';});
 const host={interruptExactTurn:async()=> 'confirmed' as const,probeTerminal:async()=> 'confirmed' as const,sessionState:()=> 'idle' as const,dispatchWake:nativeDispatch,probeWake:async()=> 'unknown' as const};
 const append=(revision:number)=>{runtime.transition({kind:'plan',parentTaskId:'parent',planRevision:revision,eventId:`plan-${revision}`,tasks:[contract]});const next={...request,planRevision:revision,turn:{...request.turn,turnId:`user-${revision}`},execution:{...request.execution,nativeTurnId:`native-${revision}`}};store.prepare(next,100+revision);store.confirmTerminal(next.turn,next.execution);return next;};
 return{dir,runtime,store,request,contract,nativeDispatch,submissions,host,append};}
it('one latest review after user append produces one actual native dispatch across all parked revisions and restart',async()=>{
 const f=fixture();f.append(1);f.append(2);
 f.runtime.transition({kind:'park',eventId:'park',parentTaskId:'parent',planRevision:2});
 f.runtime.transition({kind:'result',eventId:'result',parentTaskId:'parent',planRevision:1,taskId:'a',attempt:1,result:{sideEffect:'none',evidence:['proof'],output:'done'}});
 expect(f.runtime.pendingActions('parent').filter(a=>a.kind==='wake_review')).toHaveLength(1);
 for(let i=0;i<3;i++)await recoverInternalParentWakeActions({appId:'main',coordinator:new InternalParentWaitCoordinator(new InternalParentWaitStore(f.dir),f.host),runtime:f.runtime});
 // Count real transport submissions after CAS, not merely outbox rows.
 expect(f.submissions).toHaveLength(1);
});

const recover=(f:ReturnType<typeof fixture>)=>recoverInternalParentWakeActions({appId:'main',coordinator:new InternalParentWaitCoordinator(new InternalParentWaitStore(f.dir),f.host),runtime:f.runtime});
function joinAll(f:ReturnType<typeof fixture>,revision:number){f.runtime.transition({kind:'park',eventId:`park-${revision}`,parentTaskId:'parent',planRevision:revision});f.runtime.transition({kind:'result',eventId:'result',parentTaskId:'parent',planRevision:1,taskId:'a',attempt:1,result:{sideEffect:'none',evidence:['proof'],output:'done'}});}
it('continuous amendments and concurrent recovery drivers still submit once',async()=>{
 const f=fixture();f.append(1);f.append(2);const latest=f.append(3);joinAll(f,3);
 await Promise.all(Array.from({length:10},()=>recover(f)));for(let i=0;i<100;i++)await recover(f);
 expect(f.submissions).toHaveLength(1);expect(f.store.isCurrentWakeOwner(latest.turn)).toBe(true);
 expect(f.store.sessionWaiting('main','source')).toBe(false);
});
it('a newer plan cannot dispatch through the older wait while its own park is not yet prepared',async()=>{
 const f=fixture();f.append(1);f.runtime.transition({kind:'plan',parentTaskId:'parent',planRevision:2,eventId:'plan-2',tasks:[f.contract]});joinAll(f,2);
 await recover(f);expect(f.submissions).toHaveLength(0);
 const next={...f.request,planRevision:2,turn:{...f.request.turn,turnId:'append'},execution:{...f.request.execution,nativeTurnId:'append-native'}};
 f.store.prepare(next);f.store.confirmTerminal(next.turn,next.execution);await recover(f);expect(f.submissions).toHaveLength(1);
});
it('an unknown previously claimed intent cannot be acquired by a replacement wait, including after restart',async()=>{
 const f=fixture(),first=f.append(1);f.store.queueWake(first.turn,'same-review');
 const oldWake=f.store.read(first.turn)!.wake!;expect(f.store.claimWake(first.turn,oldWake.stableTurnId)).toBe(true);
 const second=f.append(2);f.store.queueWake(second.turn,'same-review');
 const nextWake=f.store.read(second.turn)!.wake!;expect(nextWake.stableTurnId).toBe(oldWake.stableTurnId);
 for(let i=0;i<100;i++)expect(new InternalParentWaitStore(f.dir).claimWake(second.turn,nextWake.stableTurnId)).toBe(false);
 f.store.recordWakeAcceptance(first.turn,oldWake.stableTurnId,{sessionId:'old-cold',workerGeneration:2,dispatchAttempt:1});
 expect(new InternalParentWaitStore(f.dir).claimWake(second.turn,nextWake.stableTurnId)).toBe(false);
 expect(f.store.ownsDelivery(first.turn)).toBe(true);expect(f.store.ownsDelivery(second.turn)).toBe(true);
 expect(f.store.read(second.turn)?.reconciliation?.reason).toBe('parent_review_intent_owned_by_previous_wait');
});
it('positive no-submission refusal permits transfer without inventing another native turn ID',()=>{
 const f=fixture(),first=f.append(1);const old=f.store.queueWake(first.turn,'same-review').wake!;
 f.store.claimWake(first.turn,old.stableTurnId);f.store.settleWake(first.turn,old.stableTurnId,'refused');
 const second=f.append(2),next=f.store.queueWake(second.turn,'same-review').wake!;
 expect(next.stableTurnId).toBe(old.stableTurnId);expect(f.store.claimWake(second.turn,next.stableTurnId)).toBe(true);
 expect(f.store.claimWake(first.turn,old.stableTurnId)).toBe(false);
});
it('cancellation suppresses all old waits and a late callback cannot revive the cancelled owner',async()=>{
 const f=fixture(),first=f.append(1),second=f.append(2);joinAll(f,2);
 f.runtime.transition({kind:'cancel',eventId:'cancel',parentTaskId:'parent',planRevision:2});
 for(let i=0;i<100;i++)await recover(f);expect(f.submissions).toHaveLength(0);
 expect(f.store.read(first.turn)?.phase).toBe('cancelled_waiting_delivery');expect(f.store.read(second.turn)?.phase).toBe('cancelled_waiting_delivery');
 expect(()=>f.store.recordWakeAcceptance(first.turn,'old-wake',{sessionId:'cold',workerGeneration:2})).toThrow();
});
it('a crash after publishing ownership but before its wait record does not restore the stale owner',async()=>{
 const f=fixture(),old=f.append(1),latest=f.append(2);joinAll(f,2);
 const dir=join(f.dir,'internal-parent-wait-v1');for(const name of readdirSync(dir)){const path=join(dir,name);if(name.endsWith('.json')&&JSON.parse(readFileSync(path,'utf8')).turn.turnId===latest.turn.turnId)rmSync(path);}
 expect(new InternalParentWaitStore(f.dir).isCurrentWakeOwner(old.turn)).toBe(false);
 for(let i=0;i<3;i++)await recover(f);expect(f.submissions).toHaveLength(1);
});
it('only latest owner final discharges inherited duties, even if clocks went backwards',async()=>{
 const {TurnSendLedger}=await import('../src/services/turn-send-ledger.js');const {reconcileInternalParentDeliveries}=await import('../src/services/internal-parent-delivery.js');
 const f=fixture(),first=f.append(1);const old=f.store.queueWake(first.turn,'old-review').wake!;
 f.store.claimWake(first.turn,old.stableTurnId);f.store.recordWakeAcceptance(first.turn,old.stableTurnId,{sessionId:'old-cold',workerGeneration:2,dispatchAttempt:1});
 const second={...f.request,planRevision:2,turn:{...f.request.turn,turnId:'append'},execution:{...f.request.execution,nativeTurnId:'append-native'}};
 f.store.prepare(second,1);f.store.confirmTerminal(second.turn,second.execution);
 const marker={deliveryKind:'current_session_send' as const,content:'answer',responseKind:'final' as const,targetChatId:'chat',targetRootMessageId:'root',attachmentsExpected:0};const ledger=new TurnSendLedger(f.dir);
 await ledger.execute({larkAppId:'main',sessionId:'old-cold',turnId:old.stableTurnId,dispatchAttempt:1},'final','old',async()=> 'old-final',{marker});
 expect(reconcileInternalParentDeliveries(f.dir,'main')).toBe(0);
 const next=f.store.queueWake(second.turn,'current-review').wake!;f.store.claimWake(second.turn,next.stableTurnId);f.store.recordWakeAcceptance(second.turn,next.stableTurnId,{sessionId:'new-cold',workerGeneration:3,dispatchAttempt:1});
 await ledger.execute({larkAppId:'main',sessionId:'new-cold',turnId:next.stableTurnId,dispatchAttempt:1},'final','current',async()=> 'new-final',{marker});
 expect(reconcileInternalParentDeliveries(f.dir,'main')).toBe(2);expect(f.store.ownsDelivery(first.turn)).toBe(false);expect(f.store.ownsDelivery(second.turn)).toBe(false);
});

it('refused park transfers old delivery duty to the latest continuing human execution',async()=>{
 const {TurnSendLedger}=await import('../src/services/turn-send-ledger.js');const {reconcileInternalParentDeliveries}=await import('../src/services/internal-parent-delivery.js');
 const f=fixture(),first=f.append(1),second={...f.request,planRevision:2,turn:{...f.request.turn,turnId:'continued-user'},execution:{...f.request.execution,nativeTurnId:'continued-native'}};
 f.store.prepare(second);f.store.abortBeforeStop(second.turn,'native stop refused');
 expect(f.store.isCurrentWakeOwner(first.turn)).toBe(false);expect(f.store.ownsDelivery(first.turn)).toBe(true);
 await new TurnSendLedger(f.dir).execute(second.turn,'final','complete answer',async()=> 'user-final',{marker:{deliveryKind:'current_session_send',content:'complete answer',responseKind:'final',targetChatId:'chat',targetRootMessageId:'root',attachmentsExpected:0}});
 expect(reconcileInternalParentDeliveries(f.dir,'main')).toBe(1);expect(f.store.ownsDelivery(first.turn)).toBe(false);
});
