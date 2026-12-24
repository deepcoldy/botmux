import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { stat } from 'node:fs/promises';
import { config } from '../src/config.js';
import { getBot } from '../src/bot-registry.js';
import { cardTerminalForHistoricalReply, cardTerminalForRequiredReply, readHistoricalSink, repaintAnsweredReplyCard, sweepInterruptedReplyCards, settleTurnReplyCardTerminal } from '../src/core/turn-reply-card.js';
import { updateMessage } from '../src/im/lark/client.js';
import { TurnReplyCardStore, type TurnReplyCardTransport } from '../src/services/turn-reply-card.js';
import { TurnSendLedger } from '../src/services/turn-send-ledger.js';
import { buildTurnReplyCard } from '../src/im/lark/turn-reply-card.js';
import {
  _resetForTest as resetAskBroker, registerHostAsk, restorePersistedAsks, setAskPersistStore,
  setCanTalkChecker, setCardDispatcher, submitCustomReply,
} from '../src/core/ask-broker.js';
import { createAskPersistStore } from '../src/core/ask-persist-store.js';
import type { CreateAskInput, PendingAsk } from '../src/core/ask-types.js';
vi.mock('../src/config.js', () => ({ config: { session: { dataDir: '' } } }));
vi.mock('../src/core/cost-calculator.js', () => ({ getSessionUsageSnapshot: vi.fn(() => ({ context: null, tokens: null })) }));
vi.mock('../src/im/lark/card-handler.js', () => ({ resolveCardOperatorUnionId: vi.fn() }));
vi.mock('../src/bot-registry.js', () => ({ normalizeCostDisplay: () => 'off', resolveCostDisplay: () => 'off', DEFAULT_COST_DISPLAY: 'off', getBot: vi.fn(), normalizeUsageDisplay: () => 'off' }));
vi.mock('../src/im/lark/client.js', () => ({ updateMessage: vi.fn(async () => {}), uploadFile: vi.fn(), MessageWithdrawnError: class extends Error {} }));
vi.mock('../src/i18n/index.js', () => ({ localeForBot: () => 'zh', t: (key: string) => key }));
vi.mock('../src/services/group-context-runtime.js', () => ({ observePublishedGroupMessage: vi.fn() }));
const key = { larkAppId: 'app_probe', sessionId: 'session_probe', turnId: 'om_probe' };
const input = { mode: 'unified' as const, chatId: 'oc_probe', rootId: 'om_root' };

const realSetTimeout = globalThis.setTimeout;
// Let actual filesystem callbacks settle without entering the fake timer queue.
async function yieldIO() { for (let i = 0; i < 10; i++) await stat(tmpdir()); }

function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => resolve=r); return {promise,resolve}; }
// Under high-load Bun shards, cached stat(tmpdir()) can burn 300 tight iterations
// in ~100ms before concurrent file-lock threadpool I/O finishes (#4083). Keep a
// zero-sleep fast path for the first 40 rounds, then interleave a 5ms real timer
// yield bounded by a 15s real wall-clock deadline.
async function drain<T>(p: Promise<T>): Promise<T> {
  let done = false; const watched = p.finally(() => { done = true; });
  const startedAt = performance.now();
  const maxWallMs = 15_000;
  let iterations = 0;
  for (; iterations < 2_000 && !done; iterations++) {
    await yieldIO();
    await vi.advanceTimersByTimeAsync(50);
    if (done) break;
    if (iterations >= 40) {
      if (performance.now() - startedAt >= maxWallMs) break;
      await new Promise<void>(resolve => realSetTimeout(resolve, 5));
    }
  }
  if (!done) {
    throw new Error(`probe clock drain timed out (iterations=${iterations}, elapsedMs=${Math.round(performance.now() - startedAt)})`);
  }
  return watched;
}
describe('reply-card recovery under partial writes and overlapping writers', () => {
 let dir: string; let store: TurnReplyCardStore; let io: TurnReplyCardTransport;
 let remote: string; let patches: number; let bot: any;
 let askCard: PendingAsk; let askWaiting: ReturnType<typeof registerHostAsk>; let askInput: CreateAskInput;
 beforeEach(async () => {
  vi.useFakeTimers({toFake:['Date','setTimeout','clearTimeout']}); vi.setSystemTime(1_000_000);
  dir=mkdtempSync('/tmp/botmux-card-probe-state-'); config.session.dataDir=dir;
  store=new TurnReplyCardStore(dir); patches=0; remote='';
  bot={config:{apiOnly:false,larkAppId:key.larkAppId,replyCardMode:'unified',cliId:'claude-code'}};
  vi.mocked(getBot).mockReturnValue(bot); vi.mocked(updateMessage).mockReset();
  vi.mocked(updateMessage).mockImplementation(async (_app,_id,card)=>{patches++;remote=card;});
  io={render:r=>buildTurnReplyCard(r,{canStop:true,showProcess:true}), beforeEffect:()=>{if(bot.config.apiOnly)throw Error('disabled')},
    isWithdrawn:e=>e instanceof Error && e.message==='withdrawn', send:async card=>{remote=card;return 'om_existing'},
    patch:async (_id,card)=>{patches++;remote=card}};
  await store.prepare(key,input); await store.update(key,{kind:'start'},io);
 });
 afterEach(()=>{resetAskBroker();vi.restoreAllMocks();vi.useRealTimers();rmSync(dir,{recursive:true,force:true})});
 function wireAskBroker() {
  setCanTalkChecker(()=>true);
  setCardDispatcher({send:async ask=>{askCard=ask;return {messageId:'om_ask'}}});
  setAskPersistStore(createAskPersistStore(join(dir,'ask-store')));
 }
 async function startInlineAsk() {
  wireAskBroker();
  askInput={larkAppId:key.larkAppId,sessionId:key.sessionId,chatId:input.chatId,rootMessageId:input.rootId,
   originKind:'host_explicit',requestId:'sweep-recovery',timeoutMs:60_000,answererOpenId:'ou_collaborator',
   questions:[{prompt:'Sweep recovery question',multiSelect:false,options:[{key:'yes',label:'Yes'},{key:'no',label:'No'}]}]};
  askWaiting=registerHostAsk(askInput);
  await vi.advanceTimersByTimeAsync(0);
  await store.update(key,{kind:'ask',entry:{ask:askCard}},io);
 }
 async function answerInlineAskAndRestore() {
  expect(submitCustomReply({askId:askCard.askId,by:'ou_collaborator',text:'sweep accepted answer'})).toBe('accepted');
  await expect(askWaiting).resolves.toMatchObject({kind:'answered'});
  resetAskBroker();wireAskBroker();
  expect(restorePersistedAsks(Date.now(),key.larkAppId)).toBe(1);
 }
 async function pending() {
  const real=io.patch; io.patch=async()=>{throw Error('PATCH unavailable')};
  await expect(store.update(key,{kind:'terminal',phase:'completed',durationMs:1234},io)).rejects.toThrow('PATCH unavailable');
  io.patch=real; vi.setSystemTime(2_000_000);
 }
 it('reconciles a durable answered Ask through the production recovery sweep',async()=>{
  await startInlineAsk();await answerInlineAskAndRestore();
  await sweepInterruptedReplyCards(key.larkAppId);
  const entry=store.read(key)?.asks?.[0];
  expect(entry?.result).toMatchObject({kind:'answered',comment:'sweep accepted answer'});
  expect(entry?.ask).not.toHaveProperty('ownerAnswererOpenId');
  expect(remote).toContain('sweep accepted answer');
 });
 it('recovers a clean completed provisional invalidation without changing the terminal phase',async()=>{
  await startInlineAsk();
  await store.update(key,{kind:'terminal',phase:'completed',orphanAskIds:[askCard.askId]},io);
  const clean=store.read(key)!;
  expect(clean.phase).toBe('completed');expect(clean.pendingPatch).toBeUndefined();expect(clean.publishPending).toBeUndefined();
  await answerInlineAskAndRestore();
  await sweepInterruptedReplyCards(key.larkAppId);
  const record=store.read(key)!;
  expect(record.phase).toBe('completed');
  expect(record.asks?.[0]?.result).toMatchObject({kind:'answered',comment:'sweep accepted answer'});
  expect(record.asks?.[0]?.runtimeInvalidated).toBeUndefined();
  expect(remote).toContain('sweep accepted answer');
 });
 it('keeps a clean terminal provisional result recoverable after a transient live-restore miss',async()=>{
  await startInlineAsk();
  await store.update(key,{kind:'terminal',phase:'completed',orphanAskIds:[askCard.askId]},io);
  expect(submitCustomReply({askId:askCard.askId,by:'ou_collaborator',text:'sweep accepted answer'})).toBe('accepted');
  await expect(askWaiting).resolves.toMatchObject({kind:'answered'});
  resetAskBroker();wireAskBroker();
  await sweepInterruptedReplyCards(key.larkAppId);
  expect(store.read(key)?.asks?.[0]).toMatchObject({result:{kind:'invalidated'},runtimeInvalidated:true});
  resetAskBroker();wireAskBroker();
  expect(restorePersistedAsks(Date.now(),key.larkAppId)).toBe(1);
  await sweepInterruptedReplyCards(key.larkAppId);
  const record=store.read(key)!;
  expect(record.phase).toBe('completed');
  expect(record.asks?.[0]?.result).toMatchObject({kind:'answered',comment:'sweep accepted answer'});
  expect(record.asks?.[0]?.runtimeInvalidated).toBeUndefined();
  expect(remote).toContain('sweep accepted answer');
 });
 it('treats a nonce-mismatched live Ask as orphaned without adopting its answer',async()=>{
  await startInlineAsk();await answerInlineAskAndRestore();
  const file=join(store.directory,`${store.id(key)}.json`);
  const disk=JSON.parse(readFileSync(file,'utf8'));disk.asks[0].ask.nonce='stale-nonce';writeFileSync(file,JSON.stringify(disk));
  await sweepInterruptedReplyCards(key.larkAppId);
  expect(store.read(key)?.asks?.[0]?.result).toMatchObject({kind:'invalidated'});
  expect(remote).not.toContain('sweep accepted answer');
 });
 it('settles an old disconnected reply while preserving the successor display owner',async()=>{
  await store.update(key,{kind:'terminal',phase:'ambiguous',disconnected:true},io);
  await store.update(key,{kind:'final',text:'RECOVERY_OK',source:'explicit',card:JSON.stringify({schema:'2.0',body:{elements:[{tag:'markdown',content:'RECOVERY_OK'}]}})},io);
  const ds:any={larkAppId:key.larkAppId,chatId:input.chatId,chatType:'group',rootMessageId:input.rootId,
    replyCardRunningTurnId:'successor',session:{sessionId:key.sessionId,status:'active',rootMessageId:input.rootId}};
  await drain(settleTurnReplyCardTerminal(ds,{turnId:key.turnId,status:'completed',durationMs:123},async()=>{throw Error('must patch existing card')},()=>true));
  expect(store.read(key)).toMatchObject({phase:'completed',finalDelivered:true,durationMs:123});
  expect(store.read(key)?.disconnected).toBeUndefined();
  expect(remote).toContain('RECOVERY_OK');expect(remote).not.toContain('执行状态待确认');
  expect(ds.replyCardRunningTurnId).toBe('successor');
 });
 it('forwards a nothing-to-send terminal into the persisted silent-turn card',async()=>{
  const ds:any={larkAppId:key.larkAppId,chatId:input.chatId,chatType:'group',rootMessageId:input.rootId,
    session:{sessionId:key.sessionId,status:'active',rootMessageId:input.rootId}};
  await drain(settleTurnReplyCardTerminal(ds,{turnId:key.turnId,status:'completed',durationMs:123,
    outputDisposition:'nothing_to_send'},async()=>{throw Error('must patch existing card')},()=>true));
  expect(store.read(key)).toMatchObject({phase:'completed',silentTurn:true,durationMs:123});
  expect(remote).toContain('worker.turn_terminal_receipt.silent_superseded');
  expect(remote).not.toContain('本轮没有提供最终答复');
 });
 it('does not mark a failed required-reply turn as deliberately silent',async()=>{
  const ds:any={larkAppId:key.larkAppId,chatId:input.chatId,chatType:'group',rootMessageId:input.rootId,
    session:{sessionId:key.sessionId,status:'active',rootMessageId:input.rootId}};
  await drain(settleTurnReplyCardTerminal(ds,{turnId:key.turnId,status:'failed',durationMs:88,
    outputDisposition:'nothing_to_send'},async()=>{throw Error('must patch existing card')},()=>true));
  expect(store.read(key)?.silentTurn).toBeUndefined();
  expect(remote).not.toContain('silent_superseded');
 });
 it('maps superseded ambiguous terminals to superseded phase on unified cards without interruption copy',async()=>{
  const ds:any={larkAppId:key.larkAppId,chatId:input.chatId,chatType:'group',rootMessageId:input.rootId,
    session:{sessionId:key.sessionId,status:'active',rootMessageId:input.rootId}};
  await drain(settleTurnReplyCardTerminal(ds,{turnId:key.turnId,status:'ambiguous',
    errorCode:'antigravity_turn_superseded',durationMs:120,unprocessedQueuedCount:2},
    async()=>{throw Error('must patch existing card')},()=>true));
  expect(store.read(key)).toMatchObject({phase:'superseded',durationMs:120});
  expect(store.read(key)?.unprocessedQueuedCount).toBeUndefined();
  const elementIds=(JSON.parse(remote).body?.elements??[]).map((el:any)=>el.element_id);
  expect(elementIds).toContain('botmux_turn_status');
  expect(elementIds).not.toContain('botmux_turn_progress_0');
  expect(elementIds).not.toContain('botmux_turn_queued_failed_notice');
 });
 it('silently retires an unshown unified card for a superseded ambiguous terminal without posting',async()=>{
  const unshownKey={...key,turnId:'om_unshown_superseded'};
  await store.prepare(unshownKey,{mode:'unified',chatId:input.chatId,rootId:input.rootId});
  const ds:any={larkAppId:key.larkAppId,chatId:input.chatId,chatType:'group',rootMessageId:input.rootId,
    session:{sessionId:key.sessionId,status:'active',rootMessageId:input.rootId}};
  let sent=0;
  await drain(settleTurnReplyCardTerminal(ds,{turnId:unshownKey.turnId,status:'ambiguous',
    errorCode:'antigravity_turn_superseded',durationMs:50},async()=>{sent++;return 'om_unexpected';},()=>true));
  expect(sent).toBe(0);
  expect(store.read(unshownKey)).toMatchObject({phase:'superseded'});
  expect(store.read(unshownKey)?.messageId).toBeUndefined();
 });
 it('keeps genuine ambiguous interruptions and failed terminals visible on unified cards',async()=>{
  const ds:any={larkAppId:key.larkAppId,chatId:input.chatId,chatType:'group',rootMessageId:input.rootId,
    session:{sessionId:key.sessionId,status:'active',rootMessageId:input.rootId}};
  await drain(settleTurnReplyCardTerminal(ds,{turnId:key.turnId,status:'ambiguous',
    errorCode:'antigravity_interrupted',durationMs:90},async()=>{throw Error('must patch existing card')},()=>true));
  expect(store.read(key)).toMatchObject({phase:'ambiguous'});
  const elementIds=(JSON.parse(remote).body?.elements??[]).map((el:any)=>el.element_id);
  expect(elementIds).toContain('botmux_turn_status');
  expect(elementIds).toContain('botmux_turn_progress_0');
  const failedKey={...key,turnId:'om_failed_superseded_code'};
  await store.prepare(failedKey,{mode:'unified',chatId:input.chatId,rootId:input.rootId});
  await store.update(failedKey,{kind:'start'},io);
  await drain(settleTurnReplyCardTerminal(ds,{turnId:failedKey.turnId,status:'failed',
    errorCode:'antigravity_turn_superseded',durationMs:95},async()=>{throw Error('must patch existing card')},()=>true));
  expect(store.read(failedKey)).toMatchObject({phase:'failed'});
 });
 it('sweep re-renders a settled card when externalFinal is marked after the terminal',async()=>{
  await store.update(key,{kind:'terminal',phase:'completed',silent:true,durationMs:123},io);
  const settled=store.read(key)!;
  expect(settled.messageId).toBeDefined();
  expect(settled.lastCard).toContain('silent_superseded');
  const patchesBefore=patches;
  // CLI marks external delivery after the card has already settled.
  expect(await store.noteExternalFinal(key,input.chatId)).toBe(true);
  expect(store.read(key)?.publishPending).toBe(true);
  // Startup sweep (the only daemon-wide publisher for a settled card) replays it.
  await sweepInterruptedReplyCards(key.larkAppId);
  const recovered=store.read(key)!;
  expect(patches).toBeGreaterThan(patchesBefore);
  expect(recovered.publishPending).toBeUndefined();
  expect(recovered.lastCard).not.toContain('silent_superseded');
  expect(remote).not.toContain('silent_superseded');
  // A second sweep is a no-op once the dirty flag cleared.
  const patchesAfter=patches;
  await sweepInterruptedReplyCards(key.larkAppId);
  expect(patches).toBe(patchesAfter);
 });
 it('corrects a settled card as soon as its late answer is reported, without waiting for a restart',async()=>{
  const ds:any={larkAppId:key.larkAppId,chatId:input.chatId,chatType:'group',rootMessageId:input.rootId,
    session:{sessionId:key.sessionId,status:'active',rootMessageId:input.rootId}};
  await store.update(key,{kind:'terminal',phase:'completed',silent:true,durationMs:123},io);
  expect(store.read(key)!.lastCard).toContain('silent_superseded');
  const before=patches;
  // Nothing was marked: an unproven report must not make the card look answered.
  await drain(repaintAnsweredReplyCard(ds,{turnId:key.turnId},()=>true));
  expect(patches).toBe(before);
  expect(await store.noteExternalFinal(key,input.chatId)).toBe(true);
  await drain(repaintAnsweredReplyCard(ds,{turnId:key.turnId},()=>true));
  expect(patches).toBe(before+1);
  expect(remote).not.toContain('silent_superseded');
  expect(store.read(key)).toMatchObject({phase:'completed',durationMs:123,externalFinal:true,messageId:'om_existing'});
  expect(store.read(key)?.publishPending).toBeUndefined();
  // A repeated report has nothing left to publish.
  await drain(repaintAnsweredReplyCard(ds,{turnId:key.turnId},()=>true));
  expect(patches).toBe(before+1);
 });
 it('an unpublished terminal without any answer is not turned into an answered card',async()=>{
  const ds:any={larkAppId:key.larkAppId,chatId:input.chatId,chatType:'group',rootMessageId:input.rootId,
    session:{sessionId:key.sessionId,status:'active',rootMessageId:input.rootId}};
  io.patch=async()=>{throw Error('PATCH unavailable')};
  await expect(store.update(key,{kind:'terminal',phase:'completed',silent:true},io)).rejects.toThrow('PATCH unavailable');
  expect(store.read(key)?.publishPending).toBe(true);
  await drain(repaintAnsweredReplyCard(ds,{turnId:key.turnId},()=>true));
  expect(store.read(key)?.externalFinal).toBeUndefined();
  expect(patches).toBe(0);
 });
 it('a late answer leaves a stopped turn stopped and a running turn alone',async()=>{
  const ds:any={larkAppId:key.larkAppId,chatId:input.chatId,chatType:'group',rootMessageId:input.rootId,
    session:{sessionId:key.sessionId,status:'active',rootMessageId:input.rootId}};
  await store.noteExternalFinal(key,input.chatId);
  const before=patches;
  await drain(repaintAnsweredReplyCard(ds,{turnId:key.turnId},()=>true));
  expect(patches).toBe(before);
  expect(store.read(key)?.phase).toBe('working');
  const stopped={...key,turnId:'om_stopped'};
  await store.prepare(stopped,input); await store.update(stopped,{kind:'start'},io);
  await store.update(stopped,{kind:'terminal',phase:'cancelled'},io);
  await store.noteExternalFinal(stopped,input.chatId);
  await drain(repaintAnsweredReplyCard(ds,{turnId:stopped.turnId},()=>true));
  expect(store.read(stopped)?.phase).toBe('cancelled');
  expect(store.read(stopped)?.publishPending).toBeUndefined();
 });
 it('masks a content-audit-rejected recovery PATCH instead of leaving the card unsettled',async()=>{
  // The final (with an email) is already in the card; the terminal PATCH is left
  // pending, and recovery re-renders the whole card including that final.
  const email='alice.liu@example.com';
  await store.update(key,{kind:'final',text:`作者 <${email}>`,source:'explicit',card:JSON.stringify({schema:'2.0',body:{elements:[{tag:'markdown',content:`作者 <${email}>`}]}})},io);
  await pending();
  const audit={isAxiosError:true,name:'AxiosError',message:'Request failed with status code 400',
    response:{status:400,data:{code:230028,msg:'contain sensitive data: EMAIL_ADDRESS'}}};
  const bodies:string[]=[];
  vi.mocked(updateMessage).mockImplementation(async (_app,_id,card)=>{bodies.push(card);if(card.includes(email))throw audit;patches++;remote=card;});
  await sweepInterruptedReplyCards(key.larkAppId);
  expect(bodies).toHaveLength(2);
  expect(bodies[0]).toContain(email);
  expect(remote).not.toContain(email);
  expect(remote).toContain('example.com');
  expect(remote).toContain('worker.final_output_content_audit_redacted_note');
  expect(store.read(key)?.pendingPatch).toBeUndefined();
  expect(store.read(key)?.phase).toBe('completed');
 });
 it('rebuilds a terminal update after its pending payload journal write fails',async()=>{
  const oldRemote=remote; const write=(store as any).write.bind(store);
  const fail=vi.spyOn(store as any,'write').mockImplementation((k:any,r:any)=>{
   if(r.pendingPatch)throw Object.assign(Error('injected ENOSPC pending journal'),{code:'ENOSPC'}); return write(k,r);
  });
  await expect(store.update(key,{kind:'terminal',phase:'cancelled',durationMs:100},io)).rejects.toThrow('ENOSPC');
  fail.mockRestore(); vi.setSystemTime(2_000_000);
  const disk=new TurnReplyCardStore(dir).read(key)!;
  await sweepInterruptedReplyCards(key.larkAppId); await sweepInterruptedReplyCards(key.larkAppId);
  expect(disk.phase).toBe('cancelled');expect(disk.publishPending).toBe(true);expect(patches).toBe(1);expect(remote).not.toBe(oldRemote);expect(remote).toContain('已停止');expect(store.read(key)?.publishPending).toBeUndefined();
 });
 it('retains recoverability after a refresh renderer fails',async()=>{
  await pending(); const previous=store.read(key)!.pendingPatch!.content; const oldRemote=remote;
  io.render=()=>{throw Error('injected render failure')};
  await expect(store.update(key,{kind:'refresh'},io)).rejects.toThrow('render failure');
  const disk=store.read(key)!;
  await sweepInterruptedReplyCards(key.larkAppId);await sweepInterruptedReplyCards(key.larkAppId);
  expect(disk.phase).toBe('completed');expect(disk.pendingPatch).toBeUndefined();expect(disk.publishPending).toBe(true);expect(remote).not.toBe(oldRemote);expect(patches).toBe(1);expect(store.read(key)?.publishPending).toBeUndefined();
 });
 it('rechecks terminal state under lock when a sweep queued behind its writer',async()=>{
  const actualPatch=io.patch;io.patch=async()=>{throw Error('PATCH unavailable')};
  await expect(store.update(key,{kind:'final',text:'FINAL-ANSWER-PROBE',source:'explicit',card:JSON.stringify({schema:'2.0',body:{elements:[{tag:'markdown',content:'FINAL-ANSWER-PROBE'}]}})},io)).rejects.toThrow('PATCH unavailable');
  const gate=deferred();const entered=deferred();let gates=0;
  const writer={...io,beforeEffect:async()=>{if(gates++===0){entered.resolve();await gate.promise}}};
  const terminal=store.update(key,{kind:'terminal',phase:'completed'},writer).catch(e=>e.message);await entered.promise;
  const sweep=sweepInterruptedReplyCards(key.larkAppId);await yieldIO();await vi.advanceTimersByTimeAsync(1000);
  gate.resolve();expect(await drain(terminal)).toBe('PATCH unavailable');await drain(sweep);
  const disk=store.read(key)!;
  expect(disk.phase).toBe('completed');expect(disk.finalDelivered).toBe(true);expect(disk.pendingPatch).toBeUndefined();expect(disk.publishPending).toBeUndefined();expect(remote).toContain('FINAL-ANSWER-PROBE');
  const count=patches;await sweepInterruptedReplyCards(key.larkAppId);expect(patches).toBe(count);
 });
 it('concurrent recovery callers serialize and publish only once',async()=>{
  await pending(); const gate=deferred();const entered=deferred();let active=0;let maxActive=0;
  io.patch=async(_id,card)=>{active++;maxActive=Math.max(active,maxActive);patches++;entered.resolve();await gate.promise;remote=card;active--};
  const first=store.update(key, { kind: 'recover' },io);await entered.promise;
  const others=Array.from({length:4},()=>new TurnReplyCardStore(dir).update(key, { kind: 'recover' },io));
  await yieldIO();await vi.advanceTimersByTimeAsync(1000);expect(patches).toBe(1);
  gate.resolve();await drain(Promise.all([first,...others]));expect(patches).toBe(1);expect(maxActive).toBe(1);expect(store.read(key)?.pendingPatch).toBeUndefined();
 });
 it('configuration disabled while a recovery waits for lock blocks its effect and remains retryable',async()=>{
  await pending();const gate=deferred();const entered=deferred();
  const blocker={...io,patch:async()=>{entered.resolve();await gate.promise;throw Error('first writer failed')}};
  const first=store.update(key, { kind: 'recover' },blocker).catch(e=>e.message);await entered.promise;
  const second=store.update(key, { kind: 'recover' },io).catch(e=>e.message);await yieldIO();await vi.advanceTimersByTimeAsync(500);
  bot.config.apiOnly=true;gate.resolve();expect(await drain(first)).toBe('first writer failed');expect(await drain(second)).toBe('disabled');expect(patches).toBe(0);expect(store.read(key)?.pendingPatch).toBeDefined();
  bot.config.apiOnly=false;await drain(store.update(key, { kind: 'recover' },io));expect(patches).toBe(1);
 });
 it('provider withdrawal during recovery suppresses all waiting reentries',async()=>{
  await pending();const gate=deferred();const entered=deferred();let attempts=0;
  io.patch=async()=>{attempts++;entered.resolve();await gate.promise;throw Error('withdrawn')};
  const first=store.update(key, { kind: 'recover' },io).catch(e=>e.name);await entered.promise;
  const second=store.update(key, { kind: 'recover' },io);await yieldIO();await vi.advanceTimersByTimeAsync(500);gate.resolve();
  expect(await drain(first)).toBe('ReplyCardWithdrawnError');await drain(second);await store.update(key, { kind: 'recover' },io);
  expect(attempts).toBe(1);expect(store.read(key)?.withdrawn).toBe(true);
 });
 it('human cancellation queued during recovery wins after the in-flight PATCH',async()=>{
  const actualPatch=io.patch;io.patch=async()=>{throw Error('PATCH unavailable')};
  await expect(store.update(key,{kind:'terminal',phase:'ambiguous',disconnected:true},io)).rejects.toThrow('PATCH unavailable');
  const gate=deferred();const entered=deferred();let first=true;
  io.patch=async(id,card)=>{if(first){first=false;entered.resolve();await gate.promise}await actualPatch(id,card)};
  const recovery=store.update(key, { kind: 'recover' },io);await entered.promise;
  const cancel=store.update(key,{kind:'terminal',phase:'cancelled',durationMs:444},io);
  const reentry=new TurnReplyCardStore(dir).update(key, { kind: 'recover' },io);
  await yieldIO();await vi.advanceTimersByTimeAsync(1000);gate.resolve();await drain(Promise.all([recovery,cancel,reentry]));
  expect(store.read(key)).toMatchObject({phase:'cancelled',durationMs:444});expect(store.read(key)?.pendingPatch).toBeUndefined();expect(remote).toBe(io.render(store.read(key)!));expect(patches).toBe(2);
 });
 it('recovery wait timeout does not steal the live publisher lock or duplicate its PATCH',async()=>{
  await pending();const gate=deferred();const entered=deferred();
  io.patch=async(_id,card)=>{patches++;entered.resolve();await gate.promise;remote=card};
  const first=store.update(key, { kind: 'recover' },io);await entered.promise;
  const second=store.update(key, { kind: 'recover' },io).catch(e=>e.name);await yieldIO();await vi.advanceTimersByTimeAsync(100);
  vi.setSystemTime(Date.now()+61_000);expect(await drain(second)).toBe('FileLockTimeoutError');expect(patches).toBe(1);expect(store.read(key)?.pendingPatch).toBeDefined();
  gate.resolve();await drain(first);await store.update(key, { kind: 'recover' },io);expect(patches).toBe(1);expect(store.read(key)?.pendingPatch).toBeUndefined();
 });
 it('remote accepted but acknowledgement persistence fails: new store replays exact body',async()=>{
  await pending();const expected=store.read(key)!.pendingPatch!.content;
  const write=(store as any).write.bind(store);const fail=vi.spyOn(store as any,'write').mockImplementation((k:any,r:any)=>{
   if(!r.pendingPatch)throw Error('injected acknowledgement fsync failure');return write(k,r);
  });
  await expect(store.update(key, { kind: 'recover' },io)).rejects.toThrow('fsync');expect(remote).toBe(expected);expect(store.read(key)?.pendingPatch).toBeDefined();
  fail.mockRestore();await new TurnReplyCardStore(dir).update(key, { kind: 'recover' },io);expect(patches).toBe(2);expect(remote).toBe(expected);expect(store.read(key)?.pendingPatch).toBeUndefined();
 });
 it('settles a failure-final card as ambiguous rather than refreshing working with ledger card evidence',async()=>{
  await store.update(key,{kind:'final',text:'FAILURE-DIAGNOSTIC',source:'bridge',failure:true,card:JSON.stringify({schema:'2.0',body:{elements:[{tag:'markdown',content:'FAILURE-DIAGNOSTIC'}]}})},io);
  expect(store.read(key)).toMatchObject({phase:'working',failureFinal:true,finalDelivered:true});
  await new TurnSendLedger(dir).execute(key,'final','FAILURE-DIAGNOSTIC',async()=>'om_existing',{marker:{
   deliveryKind:'current_session_send',content:'FAILURE-DIAGNOSTIC',responseKind:'final',targetChatId:input.chatId,targetRootMessageId:input.rootId,targetSessionId:key.sessionId,
  }});
  await sweepInterruptedReplyCards(key.larkAppId);
  expect(store.read(key)).toMatchObject({phase:'ambiguous',disconnected:true,failureFinal:true});
 });
 it('does not complete the source-thread card from a detoured ledger final',async()=>{
  await store.update(key,{kind:'terminal',phase:'ambiguous',disconnected:true},io);
  await new TurnSendLedger(dir).execute(key,'final','detoured answer',async()=>'om_detoured_final',{marker:{
   deliveryKind:'detoured_send',content:'detoured answer',responseKind:'final',targetChatId:'oc_other',targetRootMessageId:'om_other_root',targetSessionId:key.sessionId,
  }});
  await sweepInterruptedReplyCards(key.larkAppId);
  expect(store.read(key)).toMatchObject({phase:'ambiguous'});
  expect(store.read(key)?.externalFinal).not.toBe(true);
 });
 it('does not acknowledge an uncertain reply-card final from a separate final message',async()=>{
  await store.update(key,{kind:'terminal',phase:'ambiguous',disconnected:true},io);
  io.patch=async()=>{throw Error('card PATCH uncertain')};
  await expect(store.update(key,{kind:'final',text:'CARD-ONLY-ANSWER',source:'explicit',card:JSON.stringify({schema:'2.0',body:{elements:[{tag:'markdown',content:'CARD-ONLY-ANSWER'}]}})},io)).rejects.toThrow('card PATCH uncertain');
  expect(store.read(key)?.finalDelivered).not.toBe(true);
  await new TurnSendLedger(dir).execute(key,'final','separate answer',async()=>'om_separate_final',{marker:{
   deliveryKind:'current_session_send',content:'separate answer',responseKind:'final',targetChatId:input.chatId,targetRootMessageId:input.rootId,targetSessionId:key.sessionId,
  }});
  vi.mocked(updateMessage).mockImplementation(async()=>{throw Error('recovery PATCH still uncertain')});
  await sweepInterruptedReplyCards(key.larkAppId);
  expect(store.read(key)?.messageId).toBe('om_existing');
  expect(store.read(key)?.finalDelivered).not.toBe(true);
  expect(store.read(key)?.pendingPatch).toBeDefined();
 });
 it('accepts an own-thread external final during recovery',async()=>{
  await store.update(key,{kind:'terminal',phase:'ambiguous',disconnected:true},io);
  await new TurnSendLedger(dir).execute(key,'final','own-thread answer',async()=>'om_own_thread_final',{marker:{
   deliveryKind:'current_session_send',content:'own-thread answer',responseKind:'final',targetChatId:input.chatId,targetRootMessageId:input.rootId,targetSessionId:key.sessionId,
  }});
  await sweepInterruptedReplyCards(key.larkAppId);
  expect(store.read(key)).toMatchObject({phase:'completed',externalFinal:true});
 });
 it('does not inherit initial-attempt progress into a retry terminal',async()=>{
  const initialKey={...key,turnId:'om_retry_progress'};const retryKey={...initialKey,dispatchAttempt:1};
  await store.prepare(initialKey,input);await store.update(initialKey,{kind:'start'},io);
  await store.update(initialKey,{kind:'progress',text:'initial attempt progress'},io);
  const ds:any={larkAppId:key.larkAppId,chatId:input.chatId,chatType:'group',rootMessageId:input.rootId,
   session:{sessionId:key.sessionId,status:'active',rootMessageId:input.rootId}};
  await drain(settleTurnReplyCardTerminal(ds,{turnId:retryKey.turnId,dispatchAttempt:1,status:'completed'},io.send,()=>true));
  expect(store.read(retryKey)?.progressDelivered).toBe(false);
 });
});

describe('cardTerminalForRequiredReply fail-closed rule', () => {
  const base = { turnId: 'om_probe', status: 'completed' as const, outputDisposition: 'nothing_to_send' as const };
  it('rewrites an unanswered required empty turn to failed while preserving its fields', () => {
    const result = cardTerminalForRequiredReply(base, true, () => false);
    expect(result).toMatchObject({ turnId: 'om_probe', status: 'failed', outputDisposition: 'nothing_to_send' });
    expect(result).not.toBe(base);
  });
  it.each([
    ['the answer is already on the send ledger', true, true],
    ['the sink did not require an answer', false, false],
  ])('keeps a completed terminal when %s', (_name, answerRequired, answered) => {
    expect(cardTerminalForRequiredReply(base, answerRequired, () => answered).status).toBe('completed');
  });
  it('leaves non-completed terminals untouched even when an answer is still required', () => {
    for (const status of ['failed', 'cancelled', 'ambiguous'] as const) {
      expect(cardTerminalForRequiredReply({ ...base, status }, true, () => false).status).toBe(status);
    }
  });
  it('treats only nothing_to_send and empty_answer as silence-shaped empty output', () => {
    expect(cardTerminalForRequiredReply({ ...base, outputDisposition: 'empty_answer' }, true, () => false).status).toBe('failed');
    for (const outputDisposition of ['boundary_unobserved', 'explicit_final_delivered', undefined] as const) {
      expect(cardTerminalForRequiredReply({ ...base, outputDisposition }, true, () => false).status).toBe('completed');
    }
  });
  it('never evaluates the answer probe unless the rewrite is actually possible', () => {
    const probe = vi.fn(() => false);
    cardTerminalForRequiredReply(base, false, probe);
    cardTerminalForRequiredReply({ ...base, status: 'failed' }, true, probe);
    cardTerminalForRequiredReply({ ...base, outputDisposition: 'boundary_unobserved' }, true, probe);
    expect(probe).not.toHaveBeenCalled();
    cardTerminalForRequiredReply(base, true, probe);
    expect(probe).toHaveBeenCalledTimes(1);
  });
});

describe('cardTerminalForHistoricalReply replayed-terminal rule', () => {
  const base = { turnId: 'om_probe', status: 'completed' as const, outputDisposition: 'nothing_to_send' as const };
  const imRequired = { kind: 'im', context: {} as any, chatId: 'oc_probe', chatType: 'p2p' as const, answerRequired: true };
  const imOptional = { kind: 'im', context: {} as any, chatId: 'oc_probe', chatType: 'group' as const };
  it('rewrites a required, unanswered replayed silent turn to failed', () => {
    expect(cardTerminalForHistoricalReply(base, imRequired, () => undefined).status).toBe('failed');
  });
  it('keeps completed when the send ledger proves the final was delivered', () => {
    expect(cardTerminalForHistoricalReply(base, imRequired, () => 'om_final').status).toBe('completed');
  });
  it('keeps completed for an IM sink without an answer requirement', () => {
    expect(cardTerminalForHistoricalReply(base, imOptional, () => undefined).status).toBe('completed');
  });
  it.each([
    ['an http sink', { kind: 'http', mode: 'wait' as const }],
    ['a missing sink', undefined],
  ])('keeps completed when no required reply is provable (%s)', (_name, sink) => {
    expect(cardTerminalForHistoricalReply(base, sink as any, () => undefined).status).toBe('completed');
  });
  it('also fails closed for empty_answer on a required unanswered turn', () => {
    expect(cardTerminalForHistoricalReply({ ...base, outputDisposition: 'empty_answer' }, imRequired, () => undefined).status).toBe('failed');
  });
  it('does not read the ledger when the terminal cannot be a silence-shaped rewrite', () => {
    const probe = vi.fn(() => undefined);
    cardTerminalForHistoricalReply(base, imOptional, probe);
    cardTerminalForHistoricalReply({ ...base, status: 'failed' }, imRequired, probe);
    cardTerminalForHistoricalReply({ ...base, outputDisposition: 'boundary_unobserved' }, imRequired, probe);
    cardTerminalForHistoricalReply(base, undefined, probe);
    expect(probe).not.toHaveBeenCalled();
  });
  it('contains a throwing ledger probe and fails closed instead of breaking event acknowledgement', () => {
    const throwingProbe = vi.fn(() => { throw new SyntaxError("Expected property name or '}' in JSON"); });
    const result = cardTerminalForHistoricalReply(base, imRequired, throwingProbe);
    expect(throwingProbe).toHaveBeenCalledTimes(1);
    expect(result.status).toBe('failed');
  });
  it('a throwing probe on a non-rewritable terminal never runs and leaves the terminal untouched', () => {
    const throwingProbe = vi.fn(() => { throw new SyntaxError('corrupted ledger'); });
    const result = cardTerminalForHistoricalReply({ ...base, status: 'cancelled' }, imRequired, throwingProbe);
    expect(throwingProbe).not.toHaveBeenCalled();
    expect(result.status).toBe('cancelled');
  });
  it('survives a real corrupted send-ledger file and still fails closed', () => {
    const ledgerDir = mkdtempSync('/tmp/botmux-corrupt-ledger-');
    try {
      const ledgerKey = { larkAppId: 'app_probe', sessionId: 'session_probe', turnId: 'om_ledger', dispatchAttempt: 0 };
      const ledger = new TurnSendLedger(ledgerDir);
      const ledgerPath = ledger.recordPath(ledgerKey);
      mkdirSync(dirname(ledgerPath), { recursive: true });
      writeFileSync(ledgerPath, '{ broken json');
      const result = cardTerminalForHistoricalReply(base, imRequired, () =>
        new TurnSendLedger(ledgerDir).readFinalForAttempt(ledgerKey)?.messageId);
      expect(result.status).toBe('failed');
    } finally {
      rmSync(ledgerDir, { recursive: true, force: true });
    }
  });
});

describe('readHistoricalSink durable-read containment', () => {
  const imSink = { kind: 'im', context: {}, chatId: 'oc_probe', chatType: 'p2p', answerRequired: true } as const;
  it('returns undefined when no journal is available', () => {
    expect(readHistoricalSink(undefined, 'session', 'om_turn')).toBeUndefined();
  });
  it('passes the sink through on a healthy read', () => {
    const journal = { sink: vi.fn(() => imSink as any) };
    expect(readHistoricalSink(journal, 'session', 'om_turn')).toEqual(imSink);
    expect(journal.sink).toHaveBeenCalledWith('session', 'om_turn');
  });
  it('contains a throwing sink read instead of blocking event acknowledgement', () => {
    const journal = { sink: vi.fn(() => { throw new Error('database disk image is malformed'); }) };
    expect(readHistoricalSink(journal, 'session', 'om_turn')).toBeUndefined();
    expect(journal.sink).toHaveBeenCalledTimes(1);
  });
});
