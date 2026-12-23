import './helpers/require-fenced-data-dir.js';
import {mkdtempSync,rmSync,readdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';import {tmpdir} from 'node:os';import {afterEach,it,expect} from 'vitest';
import {InternalParentWaitStore,InternalParentWaitCoordinator,type InternalWaitRequest} from '../src/core/internal-parent-wait.js';
import {reconcileInternalParentDeliveries} from '../src/services/internal-parent-delivery.js';
import {TurnSendLedger} from '../src/services/turn-send-ledger.js';
const dirs:string[]=[];afterEach(()=>dirs.splice(0).forEach(d=>rmSync(d,{recursive:true,force:true})));
const request=(parent:string,revision=1):InternalWaitRequest=>({parentTaskId:parent,planRevision:revision,turn:{larkAppId:'main',sessionId:parent,turnId:`user-${revision}`,dispatchAttempt:1},origin:{chatId:'chat',rootMessageId:parent,sourceMessageId:'original',requesterOpenId:'human',authContextRef:'auth'},execution:{workerGeneration:1,nativeSessionId:'native',nativeTurnId:`native-${revision}`,runtimeBindingId:'binding'}});
function fixture(){const dir=mkdtempSync(join(tmpdir(),'ownership-adversarial-'));dirs.push(dir);return{dir,store:new InternalParentWaitStore(dir)};}
function fileFor(dir:string,part:string,select:(v:any)=>boolean){for(const name of readdirSync(join(dir,part))){if(!name.endsWith('.json'))continue;const path=join(dir,part,name);if(select(JSON.parse(readFileSync(path,'utf8'))))return path;}throw new Error('file missing');}
it('isolates one corrupt ownership document while recovering another proven original-entry final',async()=>{
 const f=fixture(),bad=request('bad'),good=request('healthy');
 for(const r of [bad,good]){f.store.prepare(r);f.store.confirmTerminal(r.turn,r.execution);const w=f.store.queueWake(r.turn,'ready').wake!;f.store.claimWake(r.turn,w.stableTurnId);f.store.recordWakeAcceptance(r.turn,w.stableTurnId,{sessionId:r.parentTaskId+'-resumed',workerGeneration:2,dispatchAttempt:1});}
 const w=f.store.read(good.turn)!.wake!;
 await new TurnSendLedger(f.dir).execute({larkAppId:'main',sessionId:'healthy-resumed',turnId:w.stableTurnId,dispatchAttempt:1},'final','delivered',async()=> 'message',{marker:{deliveryKind:'current_session_send',content:'answer',responseKind:'final',targetChatId:'chat',targetRootMessageId:'healthy',attachmentsExpected:0}});
 writeFileSync(fileFor(f.dir,'internal-parent-ownership-v1',v=>v.parentTaskId==='bad'),'{broken');
 const errors:unknown[]=[];
 expect(()=>reconcileInternalParentDeliveries(f.dir,'main',e=>errors.push(e))).not.toThrow();
 expect(f.store.read(good.turn)!.phase).toBe('delivered');expect(errors.length).toBeGreaterThan(0);
});
it('lost dispatched wait file cannot make the durable parent claim appear never issued',async()=>{
 const f=fixture(),old=request('parent',1),latest=request('parent',2);
 f.store.prepare(old);f.store.confirmTerminal(old.turn,old.execution);
 f.store.prepare(latest);f.store.confirmTerminal(latest.turn,latest.execution);f.store.queueWake(latest.turn,'review-intent');
 let submissions=0;const host={interruptExactTurn:async()=> 'confirmed' as const,probeTerminal:async()=> 'confirmed' as const,sessionState:()=> 'idle' as const,probeWake:async()=> 'unknown' as const,dispatchWake:async(_r:any,c:any)=>{if(!c.beforeDispatch({sessionId:'resumed',workerGeneration:2,dispatchAttempt:1,bootId:'boot'}))return 'refused' as const;submissions++;return 'accepted' as const;}};
 await new InternalParentWaitCoordinator(f.store,host).tick(latest.turn);expect(submissions).toBe(1);
 rmSync(fileFor(f.dir,'internal-parent-wait-v1',v=>v.turn.turnId===latest.turn.turnId));
 const restored=new InternalParentWaitStore(f.dir);expect(restored.isCurrentWakeOwner(old.turn)).toBe(false);
 const rebuilt=restored.read(latest.turn)!;restored.confirmTerminal(latest.turn,rebuilt.execution);restored.queueWake(latest.turn,'review-intent');
 await new InternalParentWaitCoordinator(restored,host).tick(latest.turn);
 expect(submissions).toBe(1);
});
