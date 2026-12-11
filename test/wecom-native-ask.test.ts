import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WecomBridge, type WecomCore } from '../src/im/wecom/gateway/bridge.js';
import { WecomHttpCore } from '../src/im/wecom/gateway/core-client.js';
import { _resetForTest, setCardDispatcher, registerAsk, listPendingAsks, submitAsk } from '../src/core/ask-broker.js';
import { createNativeGatewayAskDispatcher } from '../src/core/native-gateway-ask-dispatch.js';
import { nativeGatewayAskDecision, nativeGatewayAskSnapshots, nativeGatewaySettledAnswers, type NativeGatewayAskOrigin } from '../src/core/native-gateway-ask-control.js';
import { dispatchWecomAsks, wecomAskCardEvent, wecomAskText, buildWecomAskCard, type NativeAskState, type NativeAskCore } from '../src/im/wecom/gateway/native-ask.js';
import type { WecomCardEvent, WecomInboundMessage, WecomTemplateCard } from '../src/im/wecom/protocol/types.js';
import type { WecomBridgePolicy } from '../src/im/wecom/gateway/bridge/types.js';
import { wecomPlatformTakes } from './helpers/wecom-card.js';
const origin:NativeGatewayAskOrigin={sessionId:'session',turnId:'turn',workerGeneration:3,dispatchAttempt:2};
// A private chat: the ask card goes back to the conversation the turn came from.
const message:WecomInboundMessage={messageId:'m',userId:'alice',conversationId:'alice',chatType:'single',text:'question',attachments:[],replyContext:{requestId:'m'}};
const questions=[{prompt:'Choose environment',multiSelect:true,options:[{key:'linux',label:'Linux'},{key:'mac',label:'macOS'}]},{prompt:'Choose action',multiSelect:false,options:[{key:'build',label:'Build'},{key:'test',label:'Test'}]}];
const register=(extra:Record<string,unknown>={})=>registerAsk({sessionId:'session',larkAppId:'local_bot',chatId:'http:test',rootMessageId:null,questions,timeoutMs:10000,nativeGatewayOrigin:origin,...extra});
const event=(taskId:string,key:string,extra:Partial<WecomCardEvent>={}):WecomCardEvent=>({messageId:`event-${key}`,botId:'bot',userId:'alice',conversationId:'alice',chatType:'single',requestId:'callback',taskId,eventKey:key,receivedAt:Date.now(),...extra});
/** The core's ask-answer route: the decision, and the settled answer once accepted (dashboard-ipc-server.ts). */
const routeAnswer=(body:Record<string,unknown>)=>{const outcome=nativeGatewayAskDecision(body,origin,'local_bot','http:test');const answers=outcome==='accepted'&&body.action!=='delivered'?nativeGatewaySettledAnswers(body.askId):undefined;return {outcome,...(answers?{answers}:{})};};
/** Whether a card still lets anyone answer: options to tick, or a button that acts on the ask. */
const offersChoices=(card:WecomTemplateCard)=>!!card.checkbox||(card.button_list??[]).some(button=>button.key.startsWith('ask:'));
beforeEach(()=>{vi.useFakeTimers();_resetForTest();setCardDispatcher(createNativeGatewayAskDispatcher());});
afterEach(()=>{_resetForTest();vi.useRealTimers();});
function setup(){
 const state:NativeAskState={},cards:Array<[string,WecomTemplateCard]>=[],updates:WecomTemplateCard[]=[],forEveryone:boolean[]=[];
 const core:NativeAskCore={asks:async()=>nativeGatewayAskSnapshots(origin,'local_bot','http:test'),answerAsk:async(_sid,body)=>routeAnswer(body)};
 const sendCard=async(recipient:string,card:WecomTemplateCard)=>{cards.push([recipient,card]);};
 const dispatch=()=>dispatchWecomAsks({state,core,sessionId:'session',triggerId:'turn',message,sendCard,save(){},allowed:()=>true});
 const click=(key:string,extra:Partial<WecomCardEvent>={})=>wecomAskCardEvent({state,core,event:event(cards[0][1].task_id,key,extra),save(){},allowed:user=>user==='alice',update:async(card,options)=>{updates.push(card);forEveryone.push(options?.everyone===true);}});
 return {state,core,cards,updates,forEveryone,dispatch,click};
}
describe('real Ask broker through native gateway dispatcher',()=>{
 it('delivers to the private chat it came from, commits broker receipt, toggles multiple questions and resolves the actual waiting caller',async()=>{
  const result=register();const f=setup();await f.dispatch();
  expect(f.cards).toHaveLength(1);expect(f.cards[0][0]).toBe('alice');
  await Promise.resolve();expect(listPendingAsks()[0].cardMessageId).toBe(f.cards[0][1].task_id);
  const ask=listPendingAsks()[0];expect(submitAsk({askId:ask.askId,nonce:ask.nonce,by:'alice',selections:[['linux'],['test']]})).toBe('unauthorized');
  await f.click('ask:toggle:0:0');await f.click('ask:toggle:0:1');await f.click('ask:toggle:1:1');await f.click('ask:submit');
  expect(await result).toMatchObject({kind:'answered',by:'alice',answers:[['linux','mac'],['test']]});
  expect(listPendingAsks()).toHaveLength(0);
 });
 it('rejects native ACL, replay, forwarded cards and stale worker/attempt before settlement',async()=>{
  const result=register();const f=setup();await f.dispatch();
  await f.click('ask:toggle:0:0',{userId:'mallory'});await f.click('ask:toggle:0:0',{conversationId:'other'});
  expect(listPendingAsks()[0].selections).toEqual([[],[]]);
  await f.click('ask:toggle:0:0');await f.click('ask:toggle:0:0');expect(listPendingAsks()[0].selections).toEqual([['linux'],[]]);
  await f.click('ask:toggle:1:0');
  const ask=listPendingAsks()[0];
  for(const wrong of [{...origin,workerGeneration:4},{...origin,turnId:'later'},{...origin,dispatchAttempt:3}])expect(nativeGatewayAskDecision({action:'submit',askId:ask.askId,nonce:ask.nonce,by:'alice',origin:wrong},origin,'local_bot','http:test')).toBe('stale');
  await vi.advanceTimersByTimeAsync(10001);expect(await result).toMatchObject({kind:'timedOut'});
 });
 it('supports explicit askId text fallback without fake principals or a separate gateway broker',async()=>{
  const result=register({questions:[{prompt:'Explain',options:[],multiSelect:false,inputMode:'text'}]});const f=setup();await f.dispatch();
  // A form is answered by text: the card offers nothing to click, and is still one the platform takes.
  expect(offersChoices(f.cards[0][1])).toBe(false);expect(wecomPlatformTakes(f.cards[0][1])).toBe(true);const ask=listPendingAsks()[0];
  expect(await wecomAskText({state:f.state,core:f.core,message:{...message,conversationId:'alice',chatType:'single',text:`/ask ${ask.askId} use the safer option`},allowed:()=>true,reply:async()=>{}})).toBe(true);
  expect(await result).toMatchObject({kind:'answered',by:'alice',comment:'use the safer option'});
 });
 it('validates typed form fallback and forbids custom text on constrained choices',async()=>{
  let result=register({questions:[{prompt:'Count',input:{type:'number',min:1,max:3},options:[],multiSelect:false}]});let f=setup();await f.dispatch();let ask=listPendingAsks()[0];
  const send=(text:string)=>wecomAskText({state:f.state,core:f.core,message:{...message,conversationId:'alice',chatType:'single',text:`/ask ${ask.askId} ${text}`},allowed:()=>true,reply:async()=>{}});
  await send('{"q0":"99"}');expect(listPendingAsks()).toHaveLength(1);await send('{"q0":"2"}');expect(await result).toMatchObject({kind:'answered',inputs:['2']});
  result=register({requestId:'constrained',questions:[{...questions[1],allowCustom:false}]});f=setup();await f.dispatch();ask=listPendingAsks()[0];await wecomAskText({state:f.state,core:f.core,message:{...message,conversationId:'alice',chatType:'single',text:`/ask ${ask.askId} arbitrary bypass`},allowed:()=>true,reply:async()=>{}});expect(listPendingAsks()).toHaveLength(1);
  await f.click('ask:toggle:0:1');await f.click('ask:submit');expect(await result).toMatchObject({kind:'answered',answers:[['test']]});
 });
 it('keeps an uncertain native delivery at most once and refuses a false receipt',async()=>{
  const result=register();const f=setup();const reject=vi.fn(async()=>{throw new Error('ack lost');});
  const dispatch=()=>dispatchWecomAsks({state:f.state,core:f.core,sessionId:'session',triggerId:'turn',message,sendCard:reject,save(){},allowed:()=>true});
  await dispatch();await dispatch();expect(reject).toHaveBeenCalledTimes(1);expect(listPendingAsks()[0].cardMessageId).toBeUndefined();
  await vi.advanceTimersByTimeAsync(10001);expect(await result).toMatchObject({kind:'timedOut'});
 });
 it('requires explicit empty confirmation',async()=>{
  const result=register({questions:[questions[0]]});const f=setup();await f.dispatch();
  await f.click('ask:vote');expect(listPendingAsks()).toHaveLength(1);
  const confirm=f.updates.at(-1)!.button_list!.find(button=>button.style===1)!;await f.click(confirm.key);
  expect(await result).toMatchObject({kind:'answered',answers:[[]]});
 });
 // Mutation: changing the fixed page size turns this red.
 it('shows an ask of several questions four options per page, the rest behind the next-page button',async()=>{
  register({questions:[{prompt:'Pick',multiSelect:false,options:['a','b','c'].map(key=>({key,label:key.toUpperCase()}))},{prompt:'And',multiSelect:false,options:['d','e','f'].map(key=>({key,label:key.toUpperCase()}))}]});
  const f=setup();await f.dispatch();const snapshot=(await f.core.asks('session','turn'))[0];
  const options=(card:WecomTemplateCard)=>(card.button_list??[]).filter(button=>button.key.startsWith('ask:toggle:')).map(button=>button.text);
  expect(options(f.cards[0][1])).toEqual(['1.A','1.B','1.C','2.D']);
  expect(f.cards[0][1].button_list?.some(button=>button.key==='ask:page:1')).toBe(true);
  expect(options(buildWecomAskCard(snapshot,1))).toEqual(['2.E','2.F']);
 });
});

/**
 * How the core's ask-answer route answers (the delivery receipts always go
 * through the real decision):
 *  - live:     the real decision for the live execution;
 *  - stale409: 409 stale_execution — the execution is gone (session closed,
 *              another turn or worker generation);
 *  - stale200: the real decision against a newer worker generation, i.e.
 *              outcome `stale`;
 *  - error500 / network: no verdict at all.
 */
type AnswerRoute = 'live' | 'stale409' | 'stale200' | 'other409' | 'error500' | 'network';

// Buttons sit side by side and fold a longer label; a vote card gives each
// option a row of its own. Mutation: building a single-question ask as buttons,
// or submitting a vote without bringing the selection to the chosen options,
// turns these red.
describe('an ask of one choice question is a vote card', () => {
 const vote=(optionIds:string[])=>({selectedItems:[{questionKey:'q0',optionIds}]});
 const voteCard=(f:ReturnType<typeof setup>)=>f.cards[0][1];
 it('lists every option, its whole label on a row, and a single choice answers with the chosen one',async()=>{
  const labels=['WorkBuddy Web','WorkBuddy 桌面端（Electron 打包与签名流程）','Go 后端','Rust CLI','Python SDK','Docs'];
  const result=register({questions:[{prompt:'接下来想看哪条构建流程的详细步骤？',multiSelect:false,options:labels.map((label,i)=>({key:`k${i}`,label}))}]});
  const f=setup();await f.dispatch();
  const card=voteCard(f);
  expect(card.card_type).toBe('vote_interaction');
  expect(card.checkbox?.mode).toBe(0);
  expect(card.checkbox?.option_list.map(option=>option.text)).toEqual(labels);
  expect(card.button_list).toBeUndefined();
  await f.click(card.submit_button!.key,vote(['o1']));
  expect(await result).toMatchObject({kind:'answered',by:'alice',answers:[['k1']]});
  // The card now says what was answered, to what, and offers nothing more.
  const answered=f.updates.at(-1)!;
  expect(offersChoices(answered)).toBe(false);
  expect(answered.sub_title_text).toContain('接下来想看哪条构建流程的详细步骤？');
  expect(answered.sub_title_text).toContain(labels[1]);
  expect(answered.sub_title_text).not.toContain(labels[0]);
  // Its one button does nothing: no core request, no further update.
  const updates=f.updates.length;
  expect(await wecomAskCardEvent({state:f.state,core:f.core,event:event(card.task_id,answered.button_list![0].key,{messageId:'event-after'}),save(){},allowed:()=>true,update:async c=>{f.updates.push(c);}})).toBe(true);
  expect(f.updates).toHaveLength(updates);
 });
 it('a multiple choice answers with every option chosen',async()=>{
  const result=register({questions:[questions[0]]});const f=setup();await f.dispatch();
  expect(voteCard(f).checkbox?.mode).toBe(1);
  await f.click(voteCard(f).submit_button!.key,vote(['o0','o1']));
  expect(await result).toMatchObject({kind:'answered',answers:[['linux','mac']]});
 });
 it('answers with the options the card carried, not ones ticked earlier and since unticked',async()=>{
  const result=register({questions:[questions[0]]});const f=setup();await f.dispatch();
  // Ticked on the empty-answer confirmation card (buttons), then the vote card again.
  await f.click('ask:toggle:0:0');
  expect(f.updates.at(-1)?.checkbox?.option_list.map(option=>!!option.is_checked)).toEqual([true,false]);
  await f.click('ask:vote',{...vote(['o1']),messageId:'event-vote-2'});
  expect(await result).toMatchObject({kind:'answered',answers:[['mac']]});
 });
 it('ignores option ids the card never had',async()=>{
  const result=register({questions:[questions[1]]});const f=setup();await f.dispatch();
  await f.click('ask:vote',vote(['o9','x','o1']));
  expect(await result).toMatchObject({kind:'answered',answers:[['test']]});
 });
});

// A vote is one whole answer: what the card ticked, submitted at once.
// Mutation: submitting it as toggles of the shared draft plus a submit, taking
// the first of several single choices, matching any question key, taking an
// empty single choice as the default, or showing the card's guess instead of
// the answer submitted turns these red.
describe('a vote card submits its whole answer at once', () => {
 const group:WecomInboundMessage={...message,conversationId:'g',chatType:'group'};
 function fixture(){
  const state:NativeAskState={},cards:WecomTemplateCard[]=[];
  const updates:Array<{card:WecomTemplateCard;everyone:boolean;user:string;afterMs:number}>=[];
  let latencyMs=0;
  const wait=()=>latencyMs?new Promise(resolve=>setTimeout(resolve,latencyMs)):Promise.resolve();
  const core:NativeAskCore={
   asks:async()=>{await wait();return nativeGatewayAskSnapshots(origin,'local_bot','http:test');},
   answerAsk:async(_sid,body)=>{await wait();return routeAnswer(body);},
  };
  const dispatch=()=>dispatchWecomAsks({state,core,sessionId:'session',triggerId:'turn',message:group,sendCard:async(_to,card)=>{cards.push(card);},save(){},allowed:()=>true});
  const click=(user:string,key:string,options:{ids?:string[];questionKey?:string;messageId?:string}={})=>{
   const e=event(cards[0].task_id,key,{userId:user,conversationId:'g',chatType:'group',messageId:options.messageId??`${user}-${key}-${updates.length}`,
    ...(options.ids?{selectedItems:[{questionKey:options.questionKey??'q0',optionIds:options.ids}]}:{})});
   return wecomAskCardEvent({state,core,event:e,save(){},allowed:()=>true,update:async(card,o)=>{updates.push({card,everyone:o?.everyone===true,user,afterMs:Date.now()-e.receivedAt});}});
  };
  return {state,core,cards,updates,dispatch,click,latency:(ms:number)=>{latencyMs=ms;}};
 }
 const text=(card:WecomTemplateCard)=>JSON.stringify(card);
 it('two people submitting together: one whole answer reaches the CLI, and the card shows that answer',async()=>{
  for(const [question,alice,bob] of [[questions[0],['o0'],['o1']],[questions[1],['o0'],['o1']]] as const){
   _resetForTest();setCardDispatcher(createNativeGatewayAskDispatcher());
   const result=register({questions:[question]});const f=fixture();await f.dispatch();f.latency(40);
   const both=Promise.all([f.click('alice','ask:vote',{ids:[...alice]}),f.click('bob','ask:vote',{ids:[...bob]})]);
   await vi.advanceTimersByTimeAsync(1000);await both;
   const answer=await result as {answers:string[][];by:string};
   const chosen=(answer.by==='alice'?alice:bob).map(id=>question.options[Number(id.slice(1))]!.key);
   expect(answer.answers,question.prompt).toEqual([chosen]);
   const label=(key:string)=>question.options.find(option=>option.key===key)!.label;
   const other=question.options.find(option=>!chosen.includes(option.key))!.label;
   // Everyone sees the answer given; the other person sees that same answer.
   expect(f.updates.filter(update=>update.everyone)).toHaveLength(1);
   for(const update of f.updates){
    expect(offersChoices(update.card)).toBe(false);
    expect(text(update.card)).toContain(label(chosen[0]!));
    expect(text(update.card)).not.toContain(other);
   }
  }
 });
 it('a double click submits the answer once; the repeat shows it again',async()=>{
  const result=register({questions:[questions[0]]});const f=fixture();await f.dispatch();f.latency(40);
  const both=Promise.all([f.click('alice','ask:vote',{ids:['o0'],messageId:'first'}),f.click('alice','ask:vote',{ids:['o0'],messageId:'second'})]);
  await vi.advanceTimersByTimeAsync(1000);await both;
  expect(await result).toMatchObject({kind:'answered',answers:[['linux']]});
  expect(f.updates).toHaveLength(2);
  for(const update of f.updates){expect(offersChoices(update.card)).toBe(false);expect(text(update.card)).toContain('Linux');}
 });
 it('updates the card within the platform\u2019s five-second window, even with twenty options ticked',async()=>{
  const options=Array.from({length:20},(_,i)=>({key:`k${i}`,label:`Option ${i}`}));
  const result=register({questions:[{prompt:'Pick all',multiSelect:true,options}]});const f=fixture();await f.dispatch();f.latency(250);
  const clicked=f.click('alice','ask:vote',{ids:options.map((_,i)=>`o${i}`)});
  await vi.advanceTimersByTimeAsync(10_000);await clicked;
  expect(await result).toMatchObject({kind:'answered',answers:[options.map(option=>option.key)]});
  expect(f.updates).toHaveLength(1);
  expect(f.updates[0]!.afterMs).toBeLessThan(5000);
 });
 it('a single choice that is not exactly one option of its question is not taken: the ask stays open, and only the clicker gets the card back',async()=>{
  register({questions:[{...questions[1],defaultSelectedKeys:['build']}]});const f=fixture();await f.dispatch();
  const tries=[{ids:[]},{ids:['o7']},{ids:['o0','o1']},{ids:['o1'],questionKey:'q1'}];
  for(const [i,attempt] of tries.entries()){
   await f.click('alice','ask:vote',{...attempt,messageId:`try-${i}`});
   expect(listPendingAsks(),JSON.stringify(attempt)).toHaveLength(1);
   expect(listPendingAsks()[0]!.selections,JSON.stringify(attempt)).toEqual([['build']]);
   expect(offersChoices(f.updates.at(-1)!.card),JSON.stringify(attempt)).toBe(true);
   expect(f.updates.at(-1)!.everyone,JSON.stringify(attempt)).toBe(false);
  }
 });
 it('unticking a pre-ticked option and confirming answers with nothing, and the card shows nothing chosen',async()=>{
  const result=register({questions:[{...questions[0],defaultSelectedKeys:['linux']}]});const f=fixture();await f.dispatch();
  expect(f.cards[0]!.checkbox?.option_list.map(option=>!!option.is_checked)).toEqual([true,false]);
  await f.click('alice','ask:vote',{ids:[]});
  expect(listPendingAsks()).toHaveLength(1);
  const confirm=f.updates.at(-1)!.card.button_list!.find(button=>button.style===1)!;
  await f.click('alice',confirm.key);
  expect(await result).toMatchObject({kind:'answered',answers:[[]]});
  expect(text(f.updates.at(-1)!.card)).not.toContain('Linux');
  expect(f.updates.at(-1)!.everyone).toBe(true);
 });
 it('an answer the core does not take leaves the ask open, and only the clicker\u2019s card changes',async()=>{
  // Two questions: a button card. The single choice of question 2 is left empty.
  const result=register();const f=fixture();await f.dispatch();
  await f.click('alice','ask:toggle:0:0');await f.click('alice','ask:submit');
  expect(listPendingAsks()).toHaveLength(1);
  expect(offersChoices(f.updates.at(-1)!.card)).toBe(true);
  expect(f.updates.map(update=>update.everyone)).toEqual([false,false]);
  await f.click('alice','ask:toggle:1:1');await f.click('alice','ask:submit',{messageId:'submit-again'});
  expect(await result).toMatchObject({kind:'answered',answers:[['linux'],['test']]});
  expect(f.updates.at(-1)!.everyone).toBe(true);
 });
 it('after a text answer, a click on the card learns the ask is answered and changes nothing',async()=>{
  const result=register({questions:[questions[1]]});const f=fixture();await f.dispatch();const ask=listPendingAsks()[0]!;
  await wecomAskText({state:f.state,core:f.core,message:{...group,text:`/ask ${ask.askId} build it`},allowed:()=>true,reply:async()=>{}});
  await f.click('bob','ask:vote',{ids:['o1']});
  expect(await result).toMatchObject({kind:'answered',comment:'build it'});
  expect(offersChoices(f.updates.at(-1)!.card)).toBe(false);
  expect(f.updates.at(-1)!.everyone).toBe(false);
 });
 it('more than twenty options, or an input question, keeps the button card',async()=>{
  const many=Array.from({length:21},(_,i)=>({key:`k${i}`,label:`Option ${i}`}));
  register({questions:[{prompt:'Many',multiSelect:false,options:many}]});
  register({requestId:'form',questions:[{prompt:'Count',input:{type:'number',min:1,max:3},options:[{key:'a',label:'A'}],multiSelect:false}]});
  for(const snapshot of await fixture().core.asks('session','turn')){
   const card=buildWecomAskCard(snapshot);
   expect(card.checkbox,snapshot.ask.questions[0]!.prompt).toBeUndefined();
   expect(card.card_type).toBe('button_interaction');
  }
 });
});

// Review R1/R2: a button card's submit commits the core draft atomically, so a
// stale gateway snapshot (a refresh after a toggle failed) can never overwrite
// the choice. Mutation: sending cached/fresh selections via `choose` turns the
// concurrency test below red.
describe('button-card submit commits the atomic draft', () => {
 const group={...message,conversationId:'g',chatType:'group' as const};
 function coreWith(asks: NativeAskCore['asks']): NativeAskCore {
  return {asks,answerAsk:async(_sid,body)=>routeAnswer(body)};
 }
 it('commits the toggled draft even when the post-toggle snapshot refresh failed',async()=>{
  const options=Array.from({length:21},(_,i)=>({key:`k${i}`,label:`Option ${i}`}));
  const result=register({questions:[{prompt:'Pick one',multiSelect:false,options,defaultSelectedKeys:['k0']}]});
  const state:NativeAskState={};const cards:WecomTemplateCard[]=[];const updates:Array<{card:WecomTemplateCard;everyone:boolean}>=[];
  let failNextRefresh=false;
  const core:NativeAskCore=coreWith(async()=>{
   if(failNextRefresh){failNextRefresh=false;throw new Error('refresh unavailable');}
   return nativeGatewayAskSnapshots(origin,'local_bot','http:test');
  }) as NativeAskCore;
  await dispatchWecomAsks({state,core,sessionId:'session',triggerId:'turn',message:group,sendCard:async(_r,card)=>{cards.push(card);},save(){},allowed:()=>true});
  const taskId=cards[0]!.task_id;
  failNextRefresh=true;
  await expect(wecomAskCardEvent({state,core,event:event(taskId,'ask:toggle:0:1',{messageId:'toggle-1',conversationId:'g',chatType:'group'}),save(){},allowed:()=>true,update:async card=>{updates.push({card,everyone:false});}})).rejects.toThrow('refresh unavailable');
  expect(listPendingAsks()[0]!.selections).toEqual([['k1']]);
  await wecomAskCardEvent({state,core,event:event(taskId,'ask:submit',{messageId:'submit-1',conversationId:'g',chatType:'group'}),save(){},allowed:()=>true,update:async(card,o)=>{updates.push({card,everyone:o?.everyone===true});}});
  expect(await result).toMatchObject({kind:'answered',answers:[['k1']]});
 });
});

// Review: after an answer is accepted, a late callback of the same card (a new
// message id) must not replace the everyone answer card with the stale card.
describe('a late callback after acceptance', () => {
 it('shows the recorded answer to the late clicker instead of broadcasting invalidation',async()=>{
  const result=register({questions:[questions[0]]});
  const state:NativeAskState={};const cards:WecomTemplateCard[]=[];const updates:Array<{card:WecomTemplateCard;everyone:boolean}>=[];
  const core:NativeAskCore={asks:async()=>nativeGatewayAskSnapshots(origin,'local_bot','http:test'),answerAsk:async(_sid,body)=>routeAnswer(body)};
  const current=vi.fn(()=>true);
  await dispatchWecomAsks({state,core,sessionId:'session',triggerId:'turn',message:{...message,conversationId:'g',chatType:'group'},sendCard:async(_r,card)=>{cards.push(card);},save(){},allowed:()=>true});
  const taskId=cards[0]!.task_id;
  const vote={selectedItems:[{questionKey:'q0',optionIds:['o0']}]};
  const send=(messageId:string)=>wecomAskCardEvent({state,core,current,event:event(taskId,'ask:vote',{messageId,conversationId:'g',chatType:'group',...vote}),save(){},allowed:()=>true,update:async(card,o)=>{updates.push({card,everyone:o?.everyone===true});}});
  await send('vote-1');
  expect(await result).toMatchObject({kind:'answered',answers:[['linux']]});
  expect(updates.at(-1)!.everyone).toBe(true);
  current.mockReturnValue(false);
  updates.length=0;
  await send('vote-late');
  expect(updates.some(u=>u.everyone&&/已失效/.test(JSON.stringify(u.card)))).toBe(false);
  expect(JSON.stringify(updates.at(-1)!.card)).toContain('答案已提交');
  expect(updates.at(-1)!.everyone).toBe(false);
 });
});

// A button card builds its answer in the core's shared draft, toggle by
// toggle; submitting it is one request to the core, which settles the draft as
// it is then and says which answer that was.
describe('a button card answers with the core\u2019s draft', () => {
 const many=Array.from({length:21},(_,i)=>({key:`k${i}`,label:`Option ${i}`}));
 const twoMultiple=[{prompt:'Pick A',multiSelect:true,options:[{key:'a',label:'Alpha'},{key:'b',label:'Beta'}]},{prompt:'Pick B',multiSelect:true,options:[{key:'c',label:'Gamma'},{key:'d',label:'Delta'}]}];
 function fixture(){
  const state:NativeAskState={},cards:WecomTemplateCard[]=[],updates:Array<{card:WecomTemplateCard;everyone:boolean}>=[];
  let asksFailing=false,saysAnswer=true;let beforeAnswer:((body:Record<string,unknown>)=>void)|undefined;
  const core:NativeAskCore={
   asks:async()=>{if(asksFailing)throw new Error('core unreachable');return nativeGatewayAskSnapshots(origin,'local_bot','http:test');},
   answerAsk:async(_sid,body)=>{beforeAnswer?.(body);const routed=routeAnswer(body);return saysAnswer?routed:{outcome:routed.outcome};},
  };
  const dispatch=()=>dispatchWecomAsks({state,core,sessionId:'session',triggerId:'turn',message:{...message,conversationId:'g',chatType:'group'},sendCard:async(_to,card)=>{cards.push(card);},save(){},allowed:()=>true});
  const click=(user:string,key:string,messageId:string)=>wecomAskCardEvent({state,core,event:event(cards[0]!.task_id,key,{userId:user,conversationId:'g',chatType:'group',messageId}),save(){},allowed:()=>true,
   update:async(card,o)=>{updates.push({card,everyone:o?.everyone===true});}});
  return {cards,updates,dispatch,click,readsDown:(down:boolean)=>{asksFailing=down;},olderCore:()=>{saysAnswer=false;},beforeAnswer:(hook:(body:Record<string,unknown>)=>void)=>{beforeAnswer=hook;}};
 }
 const text=(card:WecomTemplateCard)=>JSON.stringify(card);
 // Mutation: building the answer from a read of the core followed by a
 // separate choose (or from the gateway's copy) turns this red.
 it('a toggle the core takes just before the submit is part of the answer, and the card shows the answer settled',async()=>{
  const result=register({questions:[{prompt:'Pick one',multiSelect:false,options:many,defaultSelectedKeys:['k0']}]});
  const f=fixture();await f.dispatch();
  // Another person's toggle lands at the core right before this submit is decided.
  f.beforeAnswer(body=>{
   if(body.action==='toggle')return;
   f.beforeAnswer(()=>{});
   const ask=listPendingAsks()[0]!;
   expect(nativeGatewayAskDecision({action:'toggle',askId:ask.askId,nonce:ask.nonce,by:'bob',origin,questionIndex:0,key:'k1'},origin,'local_bot','http:test')).toBe('toggled');
  });
  await f.click('alice','ask:submit','submit');
  expect(await result).toMatchObject({kind:'answered',answers:[['k1']]});
  expect(text(f.updates.at(-1)!.card)).toContain('Option 1');
  expect(text(f.updates.at(-1)!.card)).not.toContain('Option 0');
 });
 // Mutation: showing the gateway's copy of the draft instead of the answer the core settled turns this red.
 it('submits without reading the core back first: a toggle the core took is answered and shown, though the reads fail',async()=>{
  const result=register({questions:[{prompt:'Pick one',multiSelect:false,options:many,defaultSelectedKeys:['k0']}]});
  const f=fixture();await f.dispatch();
  f.readsDown(true);
  await expect(f.click('alice','ask:toggle:0:1','toggle')).rejects.toThrow();
  await f.click('alice','ask:submit','submit');
  expect(await result).toMatchObject({kind:'answered',answers:[['k1']]});
  expect(f.updates.at(-1)!.everyone).toBe(true);
  expect(text(f.updates.at(-1)!.card)).toContain('Option 1');
  expect(text(f.updates.at(-1)!.card)).not.toContain('Option 0');
 });
 // A core older than the gateway accepts without saying which answer it settled.
 // Mutation: falling back to the gateway's copy of the draft turns this red.
 it('a core that does not say which answer it settled gets an answer card that claims no choice',async()=>{
  const result=register({questions:[{prompt:'Pick one',multiSelect:false,options:many,defaultSelectedKeys:['k0']}]});
  const f=fixture();await f.dispatch();f.olderCore();
  // The gateway's copy keeps k0: the read after the toggle to k1 failed.
  f.readsDown(true);
  await expect(f.click('alice','ask:toggle:0:1','toggle')).rejects.toThrow();
  await f.click('alice','ask:submit','submit');
  expect(await result).toMatchObject({kind:'answered',answers:[['k1']]});
  const answered=f.updates.at(-1)!;
  expect(answered.everyone).toBe(true);
  expect(offersChoices(answered.card)).toBe(false);
  expect(text(answered.card)).toContain('Pick one');
  // Not the cached k0, not k1 either, and not "nothing chosen": no claim at all.
  expect(text(answered.card)).not.toContain('Option 0');
  expect(text(answered.card)).not.toContain('Option 1');
  expect(text(answered.card)).not.toContain('已选');
 });
 // Mutation: confirming with the draft instead of an empty answer turns this red.
 it('confirming the empty answer answers nothing, whatever was ticked since',async()=>{
  const result=register({questions:twoMultiple});const f=fixture();await f.dispatch();
  await f.click('alice','ask:submit','submit-empty');
  expect(listPendingAsks()).toHaveLength(1);
  await f.click('bob','ask:toggle:0:0','bob-ticks');
  expect(listPendingAsks()[0]!.selections).toEqual([['a'],[]]);
  await f.click('alice','ask:confirm','confirm');
  expect(await result).toMatchObject({kind:'answered',answers:[[],[]]});
  expect(text(f.updates.at(-1)!.card)).not.toContain('Alpha');
 });
 // Mutation: drawing the confirmation from the gateway's copy turns this red.
 it('the empty-answer confirmation shows nothing ticked, though the gateway\u2019s copy still had a tick',async()=>{
  register({questions:[{...twoMultiple[0]!,defaultSelectedKeys:['a']},twoMultiple[1]!]});const f=fixture();await f.dispatch();
  expect(text(f.cards[0]!)).toContain('✓');
  f.readsDown(true);
  await expect(f.click('alice','ask:toggle:0:0','untick')).rejects.toThrow();
  f.readsDown(false);
  await f.click('alice','ask:submit','submit-empty');
  const confirm=f.updates.at(-1)!.card;
  expect(confirm.button_list?.some(button=>button.key==='ask:confirm')).toBe(true);
  expect(text(confirm)).not.toContain('✓');
 });
 // Mutation: a page key that drops the confirmation, or a confirmation page
 // drawn with the copy of the draft, turns this red.
 it('paging the empty-answer confirmation stays on it: every page shows nothing ticked and confirms the empty answer',async()=>{
  const three=(q:string)=>[0,1,2].map(i=>({key:`${q}${i}`,label:`${q.toUpperCase()} option ${i}`}));
  const result=register({questions:[{prompt:'Pick A',multiSelect:true,options:three('a'),defaultSelectedKeys:['a0']},{prompt:'Pick B',multiSelect:true,options:three('b')}]});
  const f=fixture();await f.dispatch();
  // The gateway's copy keeps the default tick: the read after unticking it failed.
  f.readsDown(true);
  await expect(f.click('alice','ask:toggle:0:0','untick')).rejects.toThrow();
  f.readsDown(false);
  await f.click('alice','ask:submit','submit-empty');
  const keys=(card:WecomTemplateCard)=>(card.button_list??[]).map(button=>button.key);
  const shown=new Set<string>();
  for(let turn=0;turn<2;turn++){
   const card=f.updates.at(-1)!.card;
   expect(keys(card),`page ${turn}`).toContain('ask:confirm');
   expect(keys(card),`page ${turn}`).not.toContain('ask:submit');
   expect(text(card),`page ${turn}`).not.toContain('✓');
   for(const key of keys(card))if(key.startsWith('ask:toggle:'))shown.add(key);
   await f.click('alice',keys(card).find(key=>key.startsWith('ask:page:'))!,`next-${turn}`);
  }
  // Both pages came by: all six options were offered.
  expect(shown.size).toBe(6);
  await f.click('alice','ask:confirm','confirm');
  expect(await result).toMatchObject({kind:'answered',answers:[[],[]]});
 });
});

// Review R2: the empty-answer confirmation must commit explicit empties even if
// the shared draft changed after the confirmation card was armed.
describe('the empty-answer confirmation stays empty', () => {
 it('does not pick up a toggle that landed between arming and confirming',async()=>{
  const qs=[{prompt:'a',multiSelect:true,options:[{key:'a',label:'A'}]},{prompt:'b',multiSelect:true,options:[{key:'b',label:'B'}]}];
  const result=register({questions:qs});
  const state:NativeAskState={};const cards:WecomTemplateCard[]=[];
  const core:NativeAskCore={asks:async()=>nativeGatewayAskSnapshots(origin,'local_bot','http:test'),answerAsk:async(_s,body)=>routeAnswer(body)};
  await dispatchWecomAsks({state,core,sessionId:'session',triggerId:'turn',message:{...message,conversationId:'g',chatType:'group'},sendCard:async(_r,c)=>{cards.push(c);},save(){},allowed:()=>true});
  const taskId=cards[0]!.task_id;
  await wecomAskCardEvent({state,core,event:event(taskId,'ask:submit',{messageId:'s1',conversationId:'g',chatType:'group'}),save(){},allowed:()=>true,update:async()=>{}});
  await wecomAskCardEvent({state,core,event:event(taskId,'ask:toggle:0:0',{messageId:'t1',userId:'bob',conversationId:'g',chatType:'group'}),save(){},allowed:()=>true,update:async()=>{}});
  await wecomAskCardEvent({state,core,event:event(taskId,'ask:confirm',{messageId:'c1',conversationId:'g',chatType:'group'}),save(){},allowed:()=>true,update:async()=>{}});
  expect(await result).toMatchObject({kind:'answered',answers:[[],[]]});
 });
});

// Review R2: a rejected everyone answer card is replayed to the whole chat on a
// later click, rather than leaving the group on the old interactive card.
describe('a failed everyone answer update is replayed', () => {
 it('retries the everyone card on the next click and marks it confirmed',async()=>{
  const result=register({questions:[questions[0]]});
  const state:NativeAskState={};const cards:WecomTemplateCard[]=[];const broadcasts:boolean[]=[];
  let failFirst=true;
  const core:NativeAskCore={asks:async()=>nativeGatewayAskSnapshots(origin,'local_bot','http:test'),answerAsk:async(_s,body)=>routeAnswer(body)};
  const update=async(_card:WecomTemplateCard,o?:{everyone?:boolean})=>{const everyone=o?.everyone===true;broadcasts.push(everyone);if(everyone&&failFirst){failFirst=false;throw new Error('platform rejected');}};
  await dispatchWecomAsks({state,core,sessionId:'session',triggerId:'turn',message:{...message,conversationId:'g',chatType:'group'},sendCard:async(_r,c)=>{cards.push(c);},save(){},allowed:()=>true});
  const taskId=cards[0]!.task_id;
  const vote={selectedItems:[{questionKey:'q0',optionIds:['o0']}]};
  await wecomAskCardEvent({state,core,event:event(taskId,'ask:vote',{messageId:'v1',conversationId:'g',chatType:'group',...vote}),save(){},allowed:()=>true,update});
  expect(await result).toMatchObject({kind:'answered',answers:[['linux']]});
  const row=state.nativeAsks![taskId]!;
  expect(row.answerEveryoneConfirmed).toBe(false);
  await wecomAskCardEvent({state,core,current:()=>false,event:event(taskId,'ask:vote',{messageId:'v2',conversationId:'g',chatType:'group',...vote}),save(){},allowed:()=>true,update});
  expect(row.answerEveryoneConfirmed).toBe(true);
  expect(broadcasts).toEqual([true,true]);
  // Shown to everyone once: later clicks go to the clicker alone.
  await wecomAskCardEvent({state,core,current:()=>false,event:event(taskId,'ask:vote',{messageId:'v3',userId:'bob',conversationId:'g',chatType:'group',...vote}),save(){},allowed:()=>true,update});
  expect(broadcasts).toEqual([true,true,false]);
 });
});

// Mutation: updating the answered card for the clicker only turns this red.
describe('an ask card sent by the gateway bridge', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it('is a message of its own; answering it updates the card for the whole chat', async () => {
    const result = register({ questions: [questions[1]] });
    const root = mkdtempSync(join(tmpdir(), 'wecom-ask-bridge-'));
    roots.push(root);
    const core: WecomCore = {
      trigger: vi.fn(async () => ({ ok: true, triggerId: origin.turnId, target: { kind: 'turn' as const, sessionId: origin.sessionId } })),
      result: vi.fn(async () => ({ ok: true, state: 'running' as const })),
      interrupt: vi.fn(async () => {}),
      asks: async () => nativeGatewayAskSnapshots(origin, 'local_bot', 'http:test'),
      answerAsk: async (_sid, body) => routeAnswer(body),
    };
    const transport = {
      reply: vi.fn(async (_message: WecomInboundMessage, _text: string, _options?: { streamId?: string; finish?: boolean }) => {}),
      send: vi.fn(async (_recipient: string, _text: string) => {}),
      sendCard: vi.fn(async (_recipient: string, _card: WecomTemplateCard) => {}),
      updateCard: vi.fn(async (_event: WecomCardEvent, _card: WecomTemplateCard, _options?: { everyone?: boolean }) => {}),
    };
    const policy: WecomBridgePolicy = { allowedUsers: ['alice'], disableStreamingCard: false };
    const bridge = new WecomBridge({ botId: 'bot', stateFile: join(root, 'state.json'), allowedUsers: ['alice'], core, transport, policy: () => policy });
    await bridge.receive(message);
    await bridge.tick();
    expect(transport.sendCard).toHaveBeenCalledTimes(1);
    const card = transport.sendCard.mock.calls[0][1];
    await bridge.receiveCardEvent(event(card.task_id, 'ask:vote', { botId: 'bot', selectedItems: [{ questionKey: 'q0', optionIds: ['o0'] }] }));
    expect(await result).toMatchObject({ kind: 'answered', answers: [['build']] });
    expect(transport.updateCard).toHaveBeenCalledWith(expect.anything(), expect.anything(), { everyone: true });
  });
});

describe('answering an ask that can no longer be answered, through the gateway bridge', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  /**
   * A real bridge whose turn (session/turn of `origin`) is running with one
   * ask card delivered to Alice's private chat. Only the ask-answer route goes
   * through the real HTTP client, so a refusal reaches the gateway as it would
   * from the core.
   */
  async function bridgeFixture() {
    register();
    const root = mkdtempSync(join(tmpdir(), 'wecom-stale-ask-'));
    roots.push(root);
    const route = { mode: 'live' as AnswerRoute };
    const answerRoute = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (body.action === 'delivered' || route.mode === 'live') {
        return Response.json({ ok: true, ...routeAnswer(body) });
      }
      if (route.mode === 'stale409') {
        return Response.json({ ok: false, error: 'stale_execution' }, { status: 409 });
      }
      if (route.mode === 'stale200') {
        const newer = { ...origin, workerGeneration: origin.workerGeneration + 1 };
        return Response.json({ ok: true, outcome: nativeGatewayAskDecision(body, newer, 'local_bot', 'http:test') });
      }
      if (route.mode === 'other409') {
        return Response.json({ ok: false, error: 'session_transferring' }, { status: 409 });
      }
      if (route.mode === 'error500') {
        return Response.json({ ok: false }, { status: 500 });
      }
      throw new TypeError('fetch failed');
    });
    const http = new WecomHttpCore('http://127.0.0.1:12345', answerRoute as unknown as typeof fetch);
    const core: WecomCore = {
      trigger: vi.fn(async () => ({ ok: true, triggerId: origin.turnId, target: { kind: 'turn' as const, sessionId: origin.sessionId } })),
      result: vi.fn(async () => ({ ok: true, state: 'running' as const })),
      interrupt: vi.fn(async () => {}),
      asks: async () => nativeGatewayAskSnapshots(origin, 'local_bot', 'http:test'),
      answerAsk: (sessionId, body) => http.answerAsk(sessionId, body),
    };
    const transport = {
      reply: vi.fn(async (_message: WecomInboundMessage, _text: string, _options?: { streamId?: string; finish?: boolean }) => {}),
      send: vi.fn(async (_recipient: string, _text: string) => {}),
      sendCard: vi.fn(async (_recipient: string, _card: WecomTemplateCard) => {}),
      updateCard: vi.fn(async (_event: WecomCardEvent, _card: WecomTemplateCard) => {}),
    };
    const bridge = new WecomBridge({ botId: 'bot', stateFile: join(root, 'state.json'), allowedUsers: ['alice'], core, transport });
    await bridge.receive(message);
    await bridge.tick();
    expect(transport.sendCard).toHaveBeenCalledTimes(1);
    const askCard = transport.sendCard.mock.calls[0][1];
    const askId = listPendingAsks()[0].askId;
    // Only what the answer causes counts below.
    transport.reply.mockClear();
    answerRoute.mockClear();
    const answer = (id: string): WecomInboundMessage => ({
      ...message,
      messageId: id,
      text: `/ask ${askId} linux please`,
      replyContext: { requestId: id },
    });
    const click = (id: string): WecomCardEvent => event(askCard.task_id, 'ask:toggle:0:0', { messageId: id, botId: 'bot' });
    /** Requests the answer route got for anything but a delivery receipt. */
    const answersSent = () => answerRoute.mock.calls.filter(([, init]) => JSON.parse(String(init?.body)).action !== 'delivered');
    return { bridge, route, transport, answer, click, answersSent };
  }

  type Fixture = Awaited<ReturnType<typeof bridgeFixture>>;
  const repliesTo = (f: Fixture) => f.transport.reply.mock.calls.map(([to]) => ({ messageId: to.messageId, conversationId: to.conversationId }));
  const updatedCards = (f: Fixture) => f.transport.updateCard.mock.calls.map(([, card]) => card);

  it('a text answer the core refuses as stale_execution (409) is told once, in the answerer\'s chat', async () => {
    const f = await bridgeFixture();
    f.route.mode = 'stale409';

    await f.bridge.receive(f.answer('answer-409'));

    expect(f.answersSent()).toHaveLength(1);
    expect(repliesTo(f)).toEqual([{ messageId: 'answer-409', conversationId: 'alice' }]);
    expect(f.transport.updateCard).not.toHaveBeenCalled();
  });

  // Mutation: looking at the answer the card got only once the gateway sees
  // the task ended turns this red: the core can end the execution first.
  it('after an answer went through the card, a late click the core refuses as stale_execution (409) shows that answer to the clicker alone', async () => {
    const f = await bridgeFixture();
    const taskId = f.transport.sendCard.mock.calls[0][1].task_id;
    for (const [key, id] of [['ask:toggle:0:0', 'pick-linux'], ['ask:toggle:1:1', 'pick-test'], ['ask:submit', 'submit']] as const) {
      await f.bridge.receiveCardEvent(event(taskId, key, { messageId: id, botId: 'bot' }));
    }
    expect(listPendingAsks()).toHaveLength(0);
    const answeredForAll = f.transport.updateCard.mock.calls.at(-1)!;
    expect(answeredForAll[2]).toEqual({ everyone: true });
    // The turn's execution ends in the core; the gateway has not seen its task end yet.
    f.route.mode = 'stale409';
    await f.bridge.receiveCardEvent(event(taskId, 'ask:submit', { messageId: 'late-submit', botId: 'bot' }));
    const late = f.transport.updateCard.mock.calls.at(-1)!;
    expect(late[2]?.everyone).not.toBe(true);
    expect(offersChoices(late[1])).toBe(false);
    expect(JSON.stringify(late[1])).toContain('Linux');
  });

  it('a card click the core refuses as stale_execution (409) turns the card into a notice without buttons', async () => {
    const f = await bridgeFixture();
    f.route.mode = 'stale409';

    await f.bridge.receiveCardEvent(f.click('click-409'));

    expect(f.answersSent()).toHaveLength(1);
    const cards = updatedCards(f);
    expect(cards).toHaveLength(1);
    expect(offersChoices(cards[0])).toBe(false);
    expect(f.transport.reply).not.toHaveBeenCalled();
  });

  it('a text answer the core judges stale (200, outcome stale) is told once', async () => {
    const f = await bridgeFixture();
    f.route.mode = 'stale200';

    await f.bridge.receive(f.answer('answer-200-stale'));

    expect(f.answersSent()).toHaveLength(1);
    expect(repliesTo(f)).toEqual([{ messageId: 'answer-200-stale', conversationId: 'alice' }]);
  });

  it('after a close revoked the asking task, text and card answers are told without asking the core', async () => {
    const f = await bridgeFixture();
    const closed = await f.bridge.controlSession(
      { sessionId: origin.sessionId, operation: 'close', requestId: 'close-asking-turn' },
      async () => ({ ok: true }),
    );
    expect(closed).toMatchObject({ ok: true });

    await f.bridge.receive(f.answer('answer-after-close'));
    await f.bridge.receiveCardEvent(f.click('click-after-close'));

    expect(f.answersSent()).toEqual([]);
    expect(repliesTo(f)).toEqual([{ messageId: 'answer-after-close', conversationId: 'alice' }]);
    const cards = updatedCards(f);
    expect(cards).toHaveLength(1);
    expect(offersChoices(cards[0])).toBe(false);
  });

  // Not a verdict: the error still surfaces and nothing claims the ask is stale.
  it.each(['other409', 'error500', 'network'] as const)('%s: no stale notice, the error propagates', async mode => {
    const f = await bridgeFixture();
    f.route.mode = mode;

    // The core's own failure, not something the stale handling raised.
    const failure = { other409: 'HTTP 409', error500: 'HTTP 500', network: 'fetch failed' }[mode];
    await expect(f.bridge.receive(f.answer(`answer-${mode}`))).rejects.toThrow(failure);
    await expect(f.bridge.receiveCardEvent(f.click(`click-${mode}`))).rejects.toThrow(failure);

    expect(f.answersSent()).toHaveLength(2);
    expect(f.transport.reply).not.toHaveBeenCalled();
    expect(f.transport.updateCard).not.toHaveBeenCalled();
  });
});

describe('a stale ask stays silent toward whoever may not answer it', () => {
  it('no reply, no card update and no core request for someone without access, another chat or a repeated callback', async () => {
    register();
    const f = setup();
    await f.dispatch();
    const askId = listPendingAsks()[0].askId;
    const answerAsk = vi.spyOn(f.core, 'answerAsk');
    const replied: string[] = [];
    // The gateway knows the asking task ended.
    const current = () => false;
    const text = (id: string, extra: Partial<WecomInboundMessage> = {}) => wecomAskText({
      state: f.state,
      core: f.core,
      current,
      message: { ...message, messageId: id, text: `/ask ${askId} linux`, ...extra },
      allowed: user => user === 'alice',
      reply: async () => {
        replied.push(id);
      },
    });
    const click = (id: string, extra: Partial<WecomCardEvent> = {}) => wecomAskCardEvent({
      state: f.state,
      core: f.core,
      current,
      event: event(f.cards[0][1].task_id, 'ask:toggle:0:0', { messageId: id, ...extra }),
      save() {},
      allowed: user => user === 'alice',
      update: async card => {
        f.updates.push(card);
      },
    });

    await text('text-mallory', { userId: 'mallory' });
    await text('text-other-chat', { conversationId: 'other-chat', chatType: 'group' });
    await click('click-mallory', { userId: 'mallory' });
    await click('click-other-chat', { conversationId: 'other-chat', chatType: 'group' });
    expect(replied).toEqual([]);
    expect(f.updates).toEqual([]);

    // Alice, in her chat, is told; the same callback delivered again is not.
    await click('click-alice');
    await click('click-alice');
    await text('text-alice');
    expect(f.updates).toHaveLength(1);
    expect(offersChoices(f.updates[0])).toBe(false);
    expect(replied).toEqual(['text-alice']);
    expect(answerAsk).not.toHaveBeenCalled();
  });
});
