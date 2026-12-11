import { afterEach,describe,expect,it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync,mkdirSync,readFileSync,readdirSync,rmSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { askKeyFor } from '../src/core/ask-persist-store.js';
import { InternalTaskConfirmationStore,type InternalConfirmationBinding } from '../src/services/internal-task-confirmation.js';
const dirs:string[]=[];afterEach(()=>dirs.splice(0).forEach(d=>rmSync(d,{recursive:true,force:true})));
function fixture(){
 const dir=mkdtempSync(join(tmpdir(),'internal-confirmation-'));dirs.push(dir);
 const binding:InternalConfirmationBinding={appId:'main',parentTaskId:'parent',taskId:'task',planRevision:1,attempt:1,blockId:'a'.repeat(64),executorAppId:'remote',executionChatId:'internal',executionRootId:'work-root',askSessionId:'main-session',requestId:'explicit-1',requesterOpenId:'original-human',chatId:'original-chat',rootMessageId:'original-root',question:'是否确认执行这项变更？',blockedAt:100};
 const receipt:any={version:1,input:{larkAppId:'main',sessionId:'main-session',requestId:'explicit-1',originKind:'host_explicit',chatId:'original-chat',rootMessageId:'original-root',answererOpenId:'original-human',timeoutMs:0,questions:[{prompt:binding.question,allowCustom:false,options:[{key:'approve',label:'确认执行'},{key:'deny',label:'取消'}]}]},origin:{turnId:'main-decision',workerGeneration:1},card:{askId:'ask-1',cardMessageId:'card-1',cardDeliveredAt:101}};
 const key=createHash('sha256').update(askKeyFor('main','main-session','host_explicit','explicit-1')).digest('hex');mkdirSync(join(dir,'explicit-ask-receipts'));
 const path=join(dir,'explicit-ask-receipts',`${key}.json`),write=()=>writeFileSync(path,JSON.stringify(receipt));write();
 return{dir,binding,receipt,path,write,store:new InternalTaskConfirmationStore(dir,'main')};
}
describe('existing Ask receipts gate internal business confirmation',()=>{
 it('binds pending Ask without granting permission; only the exact original human answer is transmitted',()=>{
  const f=fixture();f.store.bind(f.binding);expect(f.store.pending()).toEqual([]);
  f.receipt.result={kind:'answered',answers:[['approve']],by:'original-human',comment:null,timedOut:false};f.write();
  const message=f.store.pending()[0];expect(message).toMatchObject({kind:'CONFIRMATION',sourceAppId:'main',targetAppId:'remote',executionChatId:'internal',payload:{blockId:f.binding.blockId,outcome:'approved'}});
  expect(message.payload).not.toHaveProperty('requesterOpenId');f.store.sent(f.binding.blockId);expect(f.store.pending()).toEqual([]);
 });
 it.each(['wrong-human','timeout','free-text','qualified-approval'] as const)('never converts %s to approval',scenario=>{
  const f=fixture();f.store.bind(f.binding);f.receipt.result={kind:'answered',answers:[['approve']],by:'original-human',comment:null,timedOut:false};
  if(scenario==='wrong-human')f.receipt.result.by='owner';
  if(scenario==='timeout')f.receipt.result={kind:'timedOut',selected:null,by:null,comment:null,timedOut:true};
  if(scenario==='free-text')f.receipt.result={...f.receipt.result,answers:[[]],customAnswers:['yes']};
  if(scenario==='qualified-approval')f.receipt.result.notes=['Only after another approval'];
  f.write();expect(f.store.pending()).toEqual([]);
 });
 it.each(['wrong-root','wrong-requester','different-question','old-card','reversed-choice'] as const)('refuses binding %s',scenario=>{
  const f=fixture();
  if(scenario==='wrong-root')f.receipt.input.rootMessageId='internal-root';
  if(scenario==='wrong-requester')f.receipt.input.answererOpenId='owner';
  if(scenario==='different-question')f.receipt.input.questions[0].prompt='Hello?';
  if(scenario==='old-card')f.receipt.card.cardDeliveredAt=99;
  if(scenario==='reversed-choice')f.receipt.input.questions[0].options[0].label='取消';
  f.write();expect(()=>f.store.bind(f.binding)).toThrow(/mismatch/);
 });
 it('denial is a distinct outcome, never a RESUMED or implicit approval',()=>{
  const f=fixture();f.store.bind(f.binding);f.receipt.result={kind:'answered',answers:[['deny']],by:'original-human',comment:null,timedOut:false};f.write();
  expect(new InternalTaskConfirmationStore(f.dir,'main').pending()[0].payload.outcome).toBe('denied');
  const original=readFileSync(f.path,'utf8');expect(original).toContain('deny');
 });
 it('an unrelated corrupt binding is retained and reported without hiding a valid decision',()=>{
  const f=fixture();f.store.bind(f.binding);f.receipt.result={kind:'answered',answers:[['approve']],by:'original-human',comment:null,timedOut:false};f.write();
  const base=join(f.dir,'internal-task-confirmation-v1');const directory=join(base,readdirSync(base)[0]);const path=join(directory,`${'f'.repeat(64)}.json`);
  writeFileSync(path,'{');const errors:unknown[]=[];
  expect(f.store.pending(error=>errors.push(error))).toHaveLength(1);expect(errors).toHaveLength(1);expect(readFileSync(path,'utf8')).toBe('{');
 });

});

describe('current execution fences a historical confirmation receipt',()=>{
 it('permits a live block but rejects cancelled, revised, retried, replaced, or resolved tasks',async()=>{
  const {isCurrentInternalConfirmation}=await import('../src/services/internal-task-confirmation.js');
  const {createInternalTaskState,transitionInternalTask}=await import('../src/core/internal-task-state.js');
  const f=fixture();f.store.bind(f.binding);f.receipt.result={kind:'answered',answers:[['approve']],by:'original-human',comment:null,timedOut:false};f.write();
  const envelope=f.store.pending()[0];
  const initial=createInternalTaskState('parent');
  // Use the durable reducer's real plan/offer/block transitions, not a fabricated status map.
  const plan=transitionInternalTask(initial,{kind:'plan',eventId:'plan',parentTaskId:'parent',planRevision:1,tasks:[{taskId:'task',operationId:'operation',dependencies:[],inputDigest:'input',contractDigest:'contract',producerId:'remote'}]}).state;
  const state=transitionInternalTask(plan,{kind:'block',eventId:'block',parentTaskId:'parent',planRevision:1,taskId:'task',attempt:1,blockId:f.binding.blockId,reason:'confirmation_needed',request:{kind:'confirmation',question:f.binding.question},receivedAt:100}).state;
  expect(isCurrentInternalConfirmation(envelope,state)).toBe(true);
  for(const mutate of [
   (s:any)=>s.phase='cancelled', (s:any)=>s.tasks.task.executionRevision++, (s:any)=>s.tasks.task.attempt++,
   (s:any)=>s.tasks.task.producerId='replacement', (s:any)=>s.tasks.task.status='completed',
   (s:any)=>delete s.tasks.task.blocks[f.binding.blockId], (s:any)=>s.tasks.task.resumedBlocks=[f.binding.blockId],
   (s:any)=>s.tasks.task.blocks[f.binding.blockId].reason='credential_needed',
  ]) {const stale=structuredClone(state);mutate(stale);expect(isCurrentInternalConfirmation(envelope,stale)).toBe(false);}
 });
});

describe('terminal Ask failures preserve blocked execution and wake exactly once',()=>{
 it.each(['timedOut','invalidated','qualified'] as const)('persists %s as a host issue rather than approval/denial',async kind=>{
  const {InternalTaskRuntimeStore}=await import('../src/core/internal-task-runtime-store.js');
  const f=fixture();f.store.bind(f.binding);
  const runtime=new InternalTaskRuntimeStore(f.dir,'main');
  runtime.transition({kind:'plan',eventId:'plan',parentTaskId:'parent',planRevision:1,tasks:[{taskId:'task',operationId:'op',dependencies:[],inputDigest:'input',contractDigest:'contract',producerId:'remote'}]});
  runtime.transition({kind:'block',eventId:'block',parentTaskId:'parent',planRevision:1,taskId:'task',attempt:1,blockId:f.binding.blockId,reason:'confirmation_needed',request:{kind:'confirmation'},receivedAt:100});
  runtime.transition({kind:'acknowledge_block',eventId:'ack',parentTaskId:'parent',planRevision:1,taskId:'task',attempt:1,blockId:f.binding.blockId});
  runtime.transition({kind:'park',eventId:'park',parentTaskId:'parent',planRevision:1});
  f.receipt.result=kind==='timedOut'?{kind:'timedOut',selected:null,by:null,comment:null,timedOut:true}
   :kind==='invalidated'?{kind:'invalidated',reason:'closed',selected:null,by:null,comment:null,timedOut:false}
   :{kind:'answered',answers:[['approve']],by:'original-human',comment:null,timedOut:false,notes:['Not before review']};f.write();
  expect(f.store.pending()).toEqual([]);
  const issues=new InternalTaskConfirmationStore(f.dir,'main').failures();expect(issues).toHaveLength(1);
  const state=runtime.transition(issues[0]);expect(state.phase).toBe('review');
  expect(state.tasks.task.blocks?.[f.binding.blockId]).toMatchObject({acknowledged:false,issue:expect.stringMatching(/^confirmation_/)});
  expect(state.tasks.task.resumedBlocks).toBeUndefined();
  expect(runtime.pendingActions('parent').filter(a=>a.kind==='wake_review')).toHaveLength(1);
  const restarted=new InternalTaskRuntimeStore(f.dir,'main');restarted.transition(issues[0]);
  expect(restarted.snapshot('parent')?.version).toBe(state.version);
  expect(restarted.pendingActions('parent').filter(a=>a.kind==='wake_review')).toHaveLength(1);
  restarted.transition({kind:'acknowledge_block',eventId:'ack-issue',parentTaskId:'parent',planRevision:1,taskId:'task',attempt:1,blockId:f.binding.blockId});
  restarted.transition({kind:'park',eventId:'park-next',parentTaskId:'parent',planRevision:1});
  restarted.transition({...issues[0],eventId:`second-ask:${issues[0].eventId}`});
  expect(restarted.snapshot('parent')?.phase).toBe('review');
  expect(restarted.snapshot('parent')?.tasks.task.blocks?.[f.binding.blockId].acknowledged).toBe(false);
  expect(restarted.pendingActions('parent').filter(a=>a.kind==='wake_review')).toHaveLength(1);
 });
 it('ignores expired confirmation for a cancelled or replaced execution',async()=>{
  const {createInternalTaskState,transitionInternalTask}=await import('../src/core/internal-task-state.js');
  const f=fixture();f.store.bind(f.binding);f.receipt.result={kind:'timedOut',selected:null,by:null,comment:null,timedOut:true};f.write();
  const issue=f.store.failures()[0];
  const plan=transitionInternalTask(createInternalTaskState('parent'),{kind:'plan',eventId:'plan',parentTaskId:'parent',planRevision:1,tasks:[{taskId:'task',operationId:'op',dependencies:[],inputDigest:'input',contractDigest:'contract',producerId:'remote'}]}).state;
  for(const mutate of [(s:any)=>s.phase='cancelled',(s:any)=>s.tasks.task.attempt++,(s:any)=>s.tasks.task.executionRevision++]){
   const stale=structuredClone(plan);mutate(stale);const reduced=transitionInternalTask(stale,issue);
   expect(reduced.actions).toEqual([]);expect(reduced.state.tasks.task.blocks).toBeUndefined();
  }
 });
});

 function replacement(f:ReturnType<typeof fixture>,requestId='explicit-2',deliveredAt=102){
  const next=structuredClone(f.receipt);delete next.result;next.input.requestId=requestId;next.card={askId:requestId,cardMessageId:`card-${requestId}`,cardDeliveredAt:deliveredAt};
  const key=createHash('sha256').update(askKeyFor('main','main-session','host_explicit',requestId)).digest('hex');
  const path=join(f.dir,'explicit-ask-receipts',`${key}.json`);writeFileSync(path,JSON.stringify(next));
  return{binding:{...f.binding,requestId},receipt:next,path};
 }
describe('expired Ask rebind uses the same business block, not new authority',()=>{
 it('retains old receipt audit, rejects a racing pending replacement, and can wake again after restart and second expiry',()=>{
  const f=fixture();f.store.bind(f.binding);f.receipt.result={kind:'timedOut',selected:null,by:null,comment:null,timedOut:true};f.write();
  const issue1=f.store.failures()[0];const second=replacement(f);f.store.bind(second.binding);
  const fresh=new InternalTaskConfirmationStore(f.dir,'main');expect(fresh.failures()).toEqual([]);fresh.bind(second.binding);
  const race=replacement(f,'explicit-3',103);expect(()=>fresh.bind(race.binding)).toThrow('confirmation_binding_conflict');
  second.receipt.result=f.receipt.result;writeFileSync(second.path,JSON.stringify(second.receipt));
  const issue2=fresh.failures()[0];expect(issue2.eventId).not.toBe(issue1.eventId);
  expect(issue2).toMatchObject({blockId:f.binding.blockId,kind:'block_issue'});
  const base=join(f.dir,'internal-task-confirmation-v1'),directory=join(base,readdirSync(base)[0]);
  const stored=JSON.parse(readFileSync(join(directory,`${f.binding.blockId}.json`),'utf8'));
  expect(stored.previousReceipts).toEqual([expect.objectContaining({requestId:'explicit-1'})]);
  expect(JSON.parse(readFileSync(f.path,'utf8')).result.kind).toBe('timedOut');
 });
 it.each(['askId','cardMessageId'] as const)('refuses a replacement request reusing the physical %s',field=>{
  const f=fixture();f.store.bind(f.binding);f.receipt.result={kind:'timedOut',selected:null,by:null,comment:null,timedOut:true};f.write();
  const next=replacement(f);next.receipt.card[field]=f.receipt.card[field];writeFileSync(next.path,JSON.stringify(next.receipt));
  expect(()=>f.store.bind(next.binding)).toThrow('confirmation_binding_conflict');expect(f.store.pending()).toEqual([]);
 });
 it('rejects request identity cycles and historical card reuse after two expirations and restart',()=>{
  const f=fixture();f.store.bind(f.binding);f.receipt.result={kind:'timedOut',selected:null,by:null,comment:null,timedOut:true};f.write();
  const next=replacement(f);f.store.bind(next.binding);next.receipt.result=f.receipt.result;writeFileSync(next.path,JSON.stringify(next.receipt));
  const restarted=new InternalTaskConfirmationStore(f.dir,'main');
  const cycle=replacement(f,'explicit-1',104);expect(()=>restarted.bind(cycle.binding)).toThrow('confirmation_binding_conflict');
  // Restore the original immutable receipt, then try a new request with its old card.
  f.write();const third=replacement(f,'explicit-3',105);third.receipt.card.cardMessageId=f.receipt.card.cardMessageId;writeFileSync(third.path,JSON.stringify(third.receipt));
  expect(()=>restarted.bind(third.binding)).toThrow('confirmation_binding_conflict');
  expect(restarted.failures()).toHaveLength(1);expect(restarted.pending()).toEqual([]);
 });
 it.each(['approve','deny'] as const)('never replaces a delivered exact %s decision even before transmission',answer=>{
  const f=fixture();f.store.bind(f.binding);f.receipt.result={kind:'answered',answers:[[answer]],by:'original-human',comment:null,timedOut:false};f.write();
  expect(()=>f.store.bind(replacement(f).binding)).toThrow('confirmation_binding_conflict');
 });
 it.each(['question','requester','older-card'] as const)('rejects %s change when repairing a closed card',scenario=>{
  const f=fixture();f.store.bind(f.binding);f.receipt.result={kind:'timedOut',selected:null,by:null,comment:null,timedOut:true};f.write();
  const next=replacement(f,'explicit-2',scenario==='older-card'?101:102);
  if(scenario==='question'){next.binding.question='Changed operation';next.receipt.input.questions[0].prompt=next.binding.question;}
  if(scenario==='requester'){next.binding.requesterOpenId='different-user';next.receipt.input.answererOpenId='different-user';}
  writeFileSync(next.path,JSON.stringify(next.receipt));expect(()=>f.store.bind(next.binding)).toThrow('confirmation_binding_conflict');
 });
});

it('compacts sent confirmations without regranting a block or depending on expired Ask history',()=>{
 const f=fixture();f.store.bind(f.binding);f.store.sent(f.binding.blockId);
 const base=join(f.dir,'internal-task-confirmation-v1'),dir=join(base,readdirSync(base)[0]);
 expect(f.store.compactTerminals()).toBe(1);
 expect(readdirSync(dir).filter(n=>n.endsWith('.json'))).toHaveLength(0);
 const restarted=new InternalTaskConfirmationStore(f.dir,'main');
 restarted.sent(f.binding.blockId);restarted.bind(f.binding);
 expect(restarted.pending()).toEqual([]);
 expect(()=>restarted.bind(replacement(f).binding)).toThrow(/conflict/);
 expect(readdirSync(dir).filter(n=>n.endsWith('.json'))).toHaveLength(0);
});
it('retires cancelled confirmations, never guessing from missing state or an expired Ask',async()=>{
 const f=fixture();f.store.bind(f.binding);
 const {createInternalTaskState,transitionInternalTask}=await import('../src/core/internal-task-state.js');
 const initial=createInternalTaskState('parent');
 const plan=transitionInternalTask(initial,{kind:'plan',eventId:'plan',parentTaskId:'parent',planRevision:1,tasks:[{taskId:'task',operationId:'operation',dependencies:[],inputDigest:'input',contractDigest:'contract',producerId:'remote'}]}).state;
 const state=transitionInternalTask(plan,{kind:'block',eventId:'block',parentTaskId:'parent',planRevision:1,taskId:'task',attempt:1,blockId:f.binding.blockId,reason:'confirmation_needed',request:{kind:'confirmation',question:f.binding.question},receivedAt:100}).state;
 f.receipt.result={kind:'timedOut',selected:null,by:null,comment:null,timedOut:true};f.write();
 for(const snapshot of [undefined,initial,state]){expect(f.store.compactTerminals(()=>snapshot)).toBe(0);expect(f.store.failures()).toHaveLength(1);}
 const cancelled=transitionInternalTask(state,{kind:'cancel',eventId:'cancel',parentTaskId:'parent',planRevision:1}).state;
 expect(f.store.compactTerminals(()=>cancelled)).toBe(1);
 const after=new InternalTaskConfirmationStore(f.dir,'main');
 expect(after.failures()).toEqual([]);expect(()=>after.bind(replacement(f).binding)).toThrow(/conflict/);
 expect(()=>after.sent(f.binding.blockId)).toThrow(/retired/);
});
