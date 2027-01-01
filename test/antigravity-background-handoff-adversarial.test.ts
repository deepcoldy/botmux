/** 覆盖 preview 向 final 交接、card/file 稳定投递 key，以及重启与 deadline 交叠。 */
import { createHash } from 'node:crypto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { config } from '../src/config.js';
import { initWorkerPool, __testOnly_resetOrdinaryImDeliveries, setActiveSessionsRegistry } from '../src/core/worker-pool.js';
import { getBot } from '../src/bot-registry.js';
import type { DaemonSession } from '../src/core/types.js';
import { EventEmitter } from 'node:events';
import { mkdirSync, rmSync } from 'node:fs';

const topicDetailMock = vi.fn(async () => ({ items: [{ message_id: 'om_root', deleted: true }] }));
const settleCodexAppBtwQuotaMock = vi.hoisted(() => vi.fn(async () => true));
vi.mock('../src/services/codex-app-btw-quota.js', () => ({ settleCodexAppBtwQuota: settleCodexAppBtwQuotaMock }));
const updateMessageMock = vi.fn(async () => {});
const uploadReplyFile = vi.fn(async (_appId: string, _file: { name: string; bytes: Buffer }) => 'file_reply');
const uploadImageMock = vi.fn(async (_appId: string, _image: string | Buffer) => 'img_v3_uploaded_preview');
const addReactionMock = vi.fn(async () => 'reaction_id');
const replyToDocCommentMock = vi.fn(async () => {});
const removeCommentReactionMock = vi.fn(async () => {});
const updateSessionMock = vi.fn();
const resolveAllowedUsersWithMapMock = vi.fn(async (_appId: string, entries: string[]) => ({
  resolved: entries,
  map: new Map(entries.map(entry => [entry, entry])),
  entryStatus: new Map(entries.map(entry => [entry, 'resolved' as const])),
}));
vi.mock('../src/im/lark/client.js', () => ({
  getMessageDetail: (...args: any[]) => topicDetailMock(...args),
  updateMessage: (...args: any[]) => updateMessageMock(...args),
  uploadFile: (appId: string, file: { name: string; bytes: Buffer }) => uploadReplyFile(appId, file),
  uploadImage: (appId: string, image: string | Buffer) => uploadImageMock(appId, image),
  addReaction: (...args: any[]) => addReactionMock(...args),
  resolveAllowedUsersWithMap: (...args: any[]) => resolveAllowedUsersWithMapMock(...args),
  removeReaction: vi.fn(async () => {}),
  sendUserMessage: vi.fn(async () => {}),
  deleteMessage: vi.fn(async () => {}),
  getChatInfo: vi.fn(),
  MessageWithdrawnError: class MessageWithdrawnError extends Error {
    constructor(id: string) { super(`withdrawn: ${id}`); this.name = 'MessageWithdrawnError'; }
  },
}));

vi.mock('../src/im/lark/doc-comment.js', () => ({
  replyToDocComment: (...args: any[]) => replyToDocCommentMock(...args),
  chunkCommentText: vi.fn((content: string) => [content]),
  unsubscribeDocFile: vi.fn(async () => {}),
  addCommentReactionChecked: vi.fn(async () => ({ ok: true, identity: 'tenant' as const })),
  removeCommentReaction: (...args: any[]) => removeCommentReactionMock(...args),
}));

vi.mock('../src/im/lark/card-builder.js', () => ({
  buildStreamingCard: vi.fn(() => '{}'),
  buildSessionCard: vi.fn(() => '{}'),
  buildTuiPromptCard: vi.fn(() => '{}'),
  buildTuiPromptResolvedCard: vi.fn(() => '{}'),
  buildTurnFailedCard: vi.fn((opts: { mentionOpenId?: string }) => JSON.stringify({ turnFailed: true, mentionOpenId: opts.mentionOpenId })),
  getCliDisplayName: vi.fn(() => 'Claude'),
}));

vi.mock('../src/bot-registry.js', () => ({
  getBot: vi.fn(() => ({
    config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code' },
    resolvedAllowedUsers: [],
    botOpenId: 'ou_bot',
    botName: 'TestBot',
  })),
  getAllBots: vi.fn(() => []),
  getBotClient: vi.fn(),
  getBotBrand: vi.fn(() => undefined),
  resolveBrandLabel: vi.fn(() => undefined),
  // Bot admin (first resolved human allowedUser) — the failure-notice fallback
  // @ target. Tests that exercise turnFailed override this per case.
  getOwnerOpenId: vi.fn(() => undefined),
  // Reply-card footer usage only renders in 'footer' mode; tests override this
  // per case. Default 'footer' keeps the positive usage-render tests below green.
  resolveUsageDisplay: vi.fn(() => 'footer'),
  normalizeUsageDisplay: vi.fn(() => 'footer'),
  // Sibling per-bot display gate read by the same reply-card usage reader;
  // default ON keeps 5h/7d quota segments in the synthesized snapshot.
  resolveShowUsageQuota: vi.fn(() => true),
  // Per-bot replyDelivery 的显式配置值。缺省给显式 'send'（绝大多数用例的前提）；
  // transcript 用例逐个翻转。undefined = 未配置，交由 effectiveReplyDelivery 按缺省
  // 解析（见 completedIdleTurnId 用例）。
  resolveReplyDelivery: vi.fn((): 'send' | 'transcript' | undefined => 'send'),
}));

vi.mock('../src/config.js', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  return {
    config: {
      web: { externalHost: 'localhost' },
      dashboard: { externalHost: 'localhost', port: 7891 },
      // Concurrent checkouts/processes must never reset each other's journals.
      session: { dataDir: mkdtempSync(join(tmpdir(), 'bridge-final-output-')) },
      daemon: { backendType: 'tmux', cliId: 'claude-code' },
    },
  };
});

vi.mock('../src/core/cost-calculator.js', () => ({
  getSessionTokenUsage: vi.fn(() => null),
  getSessionUsageWithContext: vi.fn(() => ({ snapshot: { context: null, tokens: null, turnTokens: null } })),
  getSessionUsageSnapshot: vi.fn(() => ({
    context: { usedTokens: 12_345, windowTokens: 100_000, percentUsed: 12 },
    tokens: { in: 67_890, out: 123 },
  })),
}));

vi.mock('../src/services/session-store.js', () => ({
  getSession: vi.fn(() => undefined),
  registerSessionBridgeSendMarkerCleanupFence: vi.fn(),
  cleanupSessionBridgeSendMarkers: vi.fn(),
  cleanupSessionBridgeSendMarkersNow: vi.fn(),
  closeSession: vi.fn(),
  updateSession: (...args: any[]) => updateSessionMock(...args),
  createSession: vi.fn(),
  updateSessionPid: vi.fn(),
}));

vi.mock('../src/services/frozen-card-store.js', () => ({
  deleteFrozenCards: vi.fn(),
  loadFrozenCards: vi.fn(() => new Map()),
  saveFrozenCards: vi.fn(),
}));

vi.mock('../src/services/session-lifecycle-hooks.js', () => ({
  emitSessionLifecycleHook: vi.fn(() => true),
  emitSessionStateTransitionHook: vi.fn(() => true),
  setSessionLifecycleShutdown: vi.fn(),
}));

const linkRefRuntime = vi.hoisted(() => ({ current: undefined as any }));
vi.mock('../src/services/link-ref-runtime.js', () => ({
  getLinkRefRuntime: () => linkRefRuntime.current,
}));

vi.mock('@larksuiteoapi/node-sdk', () => ({
  Client: class { constructor() {} },
  WSClient: class { start() {} },
  EventDispatcher: class { register() {} },
  LoggerLevel: { info: 2 },
}));

function makeDs(): DaemonSession {
  const fakeWorker = new EventEmitter() as any;
  fakeWorker.killed = false;
  fakeWorker.send = vi.fn();
  fakeWorker.kill = vi.fn();
  fakeWorker.pid = 99999;
  fakeWorker.stdout = new EventEmitter();
  fakeWorker.stderr = new EventEmitter();
  return {
    session: {
      sessionId: 'sid-final-out',
      rootMessageId: 'om_root',
      chatId: 'oc_chat',
      title: 'fixture',
      status: 'active' as any,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      pid: null,
      chatType: 'group',
    },
    worker: fakeWorker,
    workerPort: 0,
    workerToken: 'tok',
    larkAppId: 'app_test',
    chatId: 'oc_chat',
    chatType: 'group',
    spawnedAt: Date.now(),
    cliVersion: '1',
    lastMessageAt: Date.now(),
    hasHistory: false,
    adoptedFrom: {
      tmuxTarget: '0:1.0',
      originalCliPid: 1234,
      sessionId: 'claude-session-xyz',
      cliId: 'claude-code' as const,
      cwd: '/tmp',
    },
  };
}


import { loadWorkerPoolFunction } from './helpers/worker-pool-function-harness.js';
import { AntigravityBackgroundReplyPreview } from '../src/services/antigravity-background-reply.js';
import { ANTIGRAVITY_PREVIEW_WAIT_MS, ANTIGRAVITY_PROVIDER_DEDUP_MS, antigravityBackgroundDeliveryPath, beginAntigravityBackgroundDelivery, readAntigravityBackgroundDelivery } from '../src/services/antigravity-background-delivery.js';

const identity = { turnId: 'om_handoff', dispatchAttempt: undefined, chatId: 'oc_chat', rootMessageId: 'om_root', text: 'complete report' };
const originalUuid = 'native/path:200';
function agyDs() {
  const ds = makeDs(); ds.adoptedFrom = undefined; ds.scope = 'thread'; ds.session.scope = 'thread';
  ds.session.cliId = 'antigravity';
  return ds;
}
function carrierScope() {
  const ds = agyDs();
  const scope: Record<string, any> = {
    config, createHash, ABSORBED_REPLY_MAX_CHARS: 10,
    localeForBot: () => 'en', tr: () => 'truncated', truncateUtf16WellFormed: (s: string,n:number) => s.slice(0,n),
    repairReplyMarkdown: (s:string) => s,
    buildCanonicalFinalReplyCard: ({markdown}:any) => JSON.stringify({markdown}),
    daemonCardLocalHomeLinkMode: () => undefined,
    prepareReplyFile: async (text:string) => ({ bytes: Buffer.from(text) }),
    localAddressContextForBot: () => ({}), uploadFile: vi.fn(async () => 'file-key'),
  };
  scope.absorbedReplyUuid = loadWorkerPoolFunction('absorbedReplyUuid', scope);
  const carriers = loadWorkerPoolFunction<(...args:any[])=>Promise<string>>('deliverAntigravityBackgroundCarriers', scope);
  return { ds, scope, carriers };
}
beforeEach(async () => {
  vi.useFakeTimers({ now: 1_800_000_000_000 });
  vi.clearAllMocks();
  rmSync(config.session.dataDir, { recursive: true, force: true }); mkdirSync(config.session.dataDir, { recursive: true });
  vi.mocked(getBot).mockReturnValue({ config: { larkAppId:'app_test', larkAppSecret:'secret', cliId:'antigravity' }, resolvedAllowedUsers:[],botOpenId:'ou_bot',botName:'TestBot' } as any);
  uploadReplyFile.mockReset().mockResolvedValue('file_reply');
});
afterEach(async () => {
  const { __testOnlyDrainTurnReplyTools } = await import('../src/core/turn-reply-card.js');
  await __testOnlyDrainTurnReplyTools();
  const { __testOnly_closeSkillFeedbackStores } = await import('../src/services/skill-feedback-store.js');
  await __testOnly_closeSkillFeedbackStores();
  __testOnly_resetOrdinaryImDeliveries(); setActiveSessionsRegistry(undefined);
  rmSync(config.session.dataDir, { recursive:true, force:true }); vi.useRealTimers();
});

describe('Background preview handoff', () => {
  it('freezes the recovered background card during final retries', async () => {
    const ds = agyDs();
    const bot = getBot('app_test');
    bot.config.replyFooterSession = true;
    const sessionReply = vi.fn().mockRejectedValueOnce(new Error('transient')).mockResolvedValue('om_card');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
    deliver(ds, { type: 'final_output', sessionId: ds.session.sessionId, turnId: identity.turnId,
      lastUuid: 'retry-final', content: identity.text, antigravityBackgroundReplyUuid: originalUuid }, 'retry', 0);
    await vi.advanceTimersByTimeAsync(100);
    expect(sessionReply).toHaveBeenCalledOnce();
    bot.config.replyFooterEnabled = false;
    await vi.advanceTimersByTimeAsync(5000);
    expect(sessionReply).toHaveBeenCalledTimes(2);
    const [first, retry] = sessionReply.mock.calls;
    expect(first[1]).toContain('sid: sid-fina');
    expect(retry[5].uuid).toBe(first[5].uuid);
    expect(retry[1]).toBe(first[1]);
  });

  it('does not replace a valid reply effort target with an auxiliary background carrier',async()=>{
    const ds=agyDs();
    const bot=getBot('app_test');
    bot.config.model='gemini-4-neon-medium';
    ds.activeModel='gemini-4-neon-medium';ds.activeReasoningEffort='medium';ds.workerReady=true;
    ds.workerGeneration=7;ds.session.workerGeneration=7;ds.session.cliSessionId='native-current';
    const previous={messageId:'om_previous',nonce:'still-valid',workerGeneration:7,nativeId:'native-current'};
    ds.replyEffortTarget=previous;
    const sessionReply=vi.fn(async()=> 'om_background');
    initWorkerPool({sessionReply,getSessionWorkingDir:()=>'/tmp',getActiveCount:()=>1,closeSession:vi.fn()});
    const {__testOnly_deliverFinalOutput:deliver}=await import('../src/core/worker-pool.js');
    deliver(ds,{type:'final_output',sessionId:ds.session.sessionId,turnId:identity.turnId,
      lastUuid:'background-final',content:identity.text,antigravityBackgroundReplyUuid:originalUuid},'probe',0);
    await vi.advanceTimersByTimeAsync(100);
    expect(sessionReply).toHaveBeenCalledOnce();
    expect(sessionReply.mock.calls[0][1]).not.toContain('reply_effort_nonce');
    expect(ds.replyEffortTarget).toEqual(previous);
  });

  it('does not recreate a cleaned delivery journal from a late suppressed preview after close',async()=>{
    const ds=agyDs();
    vi.mocked(getBot).mockReturnValue({...getBot('app_test'),config:{...getBot('app_test').config,cliId:'antigravity',apiOnly:true}} as any);
    initWorkerPool({sessionReply:vi.fn(async()=> 'om_unwanted'),getSessionWorkingDir:()=>'/tmp',getActiveCount:()=>1,closeSession:vi.fn()});
    const {__testOnly_setupWorkerHandlers}=await import('../src/core/worker-pool.js');
    __testOnly_setupWorkerHandlers(ds,ds.worker!);
    const path=antigravityBackgroundDeliveryPath(config.session.dataDir,ds.session.sessionId)!;
    ds.session.status='closed';ds.worker!.killed=true;
    rmSync(path,{force:true});
    ds.worker!.emit('message',{type:'absorbed_reply',turnId:identity.turnId,answer:identity.text,replyUuid:originalUuid,source:'text',progress:true,backgroundProgress:true});
    await vi.advanceTimersByTimeAsync(1);
    const {existsSync}=await import('node:fs');expect(existsSync(path)).toBe(false);
  });

  it('does not apply native preview recovery to local-turn output',async()=>{
    const ds=agyDs();const sessionReply=vi.fn(async()=> 'om_local');
    initWorkerPool({sessionReply,getSessionWorkingDir:()=>'/tmp',getActiveCount:()=>1,closeSession:vi.fn()});
    const {__testOnly_deliverFinalOutput:deliver}=await import('../src/core/worker-pool.js');const complete=vi.fn();
    deliver(ds,{type:'final_output',sessionId:ds.session.sessionId,turnId:identity.turnId,lastUuid:'local-final',content:'Local result',kind:'local-turn',userText:'Local question',antigravityBackgroundReplyUuid:originalUuid},'local',0,complete);
    await vi.advanceTimersByTimeAsync(100);await vi.waitFor(()=>expect(complete).toHaveBeenCalledWith(true,'om_local'));
    expect(sessionReply).toHaveBeenCalledOnce();expect((sessionReply.mock.calls[0] as any[])[5]?.uuid).not.toMatch(/^ar_/);
  });

  it.each(['short','long'])('records a known successful last %s carrier returning across the dedup deadline',async shape=>{
    const h=carrierScope();const id={...identity,text:shape==='short'?'short':'long carrier text for file'};
    const path=antigravityBackgroundDeliveryPath(config.session.dataDir,h.ds.session.sessionId)!;
    beginAntigravityBackgroundDelivery(path,id,originalUuid);vi.advanceTimersByTime(ANTIGRAVITY_PROVIDER_DEDUP_MS-100);
    const post=vi.fn(async(_body:string,kind:string)=>{
      if((shape==='short'&&kind==='interactive')||(shape==='long'&&kind==='file'))vi.advanceTimersByTime(200);
      return kind==='file'?'om_known_file':'om_known_card';
    });
    await expect(h.carriers(h.ds,id,originalUuid,post,()=>true,true)).resolves.toBe('om_known_card');
    expect(readAntigravityBackgroundDelivery(path,id)?.status).toBe('delivered');
  });

  it('captures an API waiter before native recovery can post an IM carrier', async()=>{
    const ds=agyDs(); const resolve=vi.fn(); ds.pendingWaitPromises=new Map([[identity.turnId,{resolve} as any]]);
    const sessionReply=vi.fn(async()=> 'om_unwanted');
    initWorkerPool({sessionReply,getSessionWorkingDir:()=>'/tmp',getActiveCount:()=>1,closeSession:vi.fn()});
    const path=antigravityBackgroundDeliveryPath(config.session.dataDir,ds.session.sessionId)!;
    beginAntigravityBackgroundDelivery(path,identity,originalUuid);vi.advanceTimersByTime(ANTIGRAVITY_PREVIEW_WAIT_MS);
    const complete=vi.fn(); const {__testOnly_deliverFinalOutput:deliver}=await import('../src/core/worker-pool.js');
    deliver(ds,{type:'final_output',sessionId:ds.session.sessionId,turnId:identity.turnId,lastUuid:'api-final',content:identity.text,antigravityBackgroundReplyUuid:originalUuid},'api',0,complete);
    expect(resolve).toHaveBeenCalledWith(identity.text);expect(complete).toHaveBeenCalledWith(true);expect(sessionReply).not.toHaveBeenCalled();
  });

  it('preserves both carrier keys through real OutputDeliveryControl and the outer final ledger',async()=>{
    const {OutputDeliveryJournal}=await import('../src/services/output-delivery-journal.js');
    const {OutputDeliveryCoordinator}=await import('../src/services/output-delivery-coordinator.js');
    const {outputSnapshot}=await import('../src/services/universal-output-handoff.js');
    const {TurnSendLedger}=await import('../src/services/turn-send-ledger.js');
    const {__testOnly_deliverFinalOutput:deliver,isInternalBridgeFinal,absorbedReplyUuid}=await import('../src/core/worker-pool.js');
    const {MessageWithdrawnError}=await import('../src/im/lark/client.js');
    const ds=agyDs();const text='Long carrier report. '.repeat(400);const id={...identity,text};
    const path=antigravityBackgroundDeliveryPath(config.session.dataDir,ds.session.sessionId)!;
    beginAntigravityBackgroundDelivery(path,id,originalUuid);vi.advanceTimersByTime(ANTIGRAVITY_PREVIEW_WAIT_MS);
    const msg:any={type:'final_output',sessionId:ds.session.sessionId,turnId:identity.turnId,lastUuid:'universal-final',content:text,antigravityBackgroundReplyUuid:originalUuid};
    const sends=vi.fn(async(_a:string,_b:string,kind:string)=>kind==='file'?'om_file':'om_card');
    initWorkerPool({sessionReply:sends,getSessionWorkingDir:()=>'/tmp',getActiveCount:()=>1,closeSession:vi.fn()});
    const journal=new OutputDeliveryJournal(config.session.dataDir,ds.larkAppId);
    try {
      const record=journal.accept(outputSnapshot(ds.larkAppId,msg),{kind:'im',context:{target:{mode:'thread',rootMessageId:'om_root'}},chatId:ds.chatId,chatType:ds.chatType});
      const outer=loadWorkerPoolFunction<(...args:any[])=>Promise<any>>('deliverFinalOutputWithOutputControl',{
        config,TurnSendLedger,MessageWithdrawnError,isInternalBridgeFinal,deliverFinalOutput:deliver,
        bridgeFinalOutputUuid:()=> 'bf_outer-original',beginFinalOutputDelivery:()=>()=>{},sessionPromptInjection:()=> 'default',interruptedOwnerReply:()=>undefined,
      });
      const settled=vi.fn(); const errors=vi.fn();
      const run=new OutputDeliveryCoordinator(journal).deliver(record,{owns:()=>true,settled,error:errors,
        process:(_r:any,control:any)=>outer(ds,msg,'outer-ledger',control,{mode:'thread',rootMessageId:'om_root'})});
      await vi.advanceTimersByTimeAsync(100);
      expect(errors.mock.calls).toEqual([]);
      await vi.waitFor(()=>expect(settled).toHaveBeenCalled()); await run;
      expect(errors).not.toHaveBeenCalled();
      expect(sends.mock.calls.map((c:any[])=>[c[2],c[5]?.uuid])).toEqual([
        ['interactive',absorbedReplyUuid(ds.session.sessionId,identity.turnId,originalUuid)],
        ['file',absorbedReplyUuid(ds.session.sessionId,identity.turnId,originalUuid+':file')],
      ]);
      expect(journal.read(record.id)?.state).toBe('settled');
    } finally {journal.close();}
  });

  it('keeps the wait deadline through repeated retries and worker restart', () => {
    const path = antigravityBackgroundDeliveryPath(config.session.dataDir,'sid-final-out')!;
    const at = Date.now(); beginAntigravityBackgroundDelivery(path,identity,originalUuid);
    const candidate:any={uuid:originalUuid,kind:'assistant_final',text:identity.text,timestampMs:at};
    for(let i=0;i<20;i++) {
      vi.advanceTimersByTime(ANTIGRAVITY_PREVIEW_WAIT_MS/20);
      const restarted=new AntigravityBackgroundReplyPreview(()=>path);
      restarted.take(identity,candidate,identity);
    }
    expect(new AntigravityBackgroundReplyPreview(()=>path).hasUnacknowledgedText(identity,identity.text,false,identity)).toBe(false);
    expect(new AntigravityBackgroundReplyPreview(()=>path).recoveryUuid(identity,identity.text,identity)).toBe(originalUuid);
    expect(readAntigravityBackgroundDelivery(path,identity)?.at).toBe(at);
  });

  it('rechecks the provider dedup deadline after a long upload before a second carrier', async () => {
    const h=carrierScope();
    const path=antigravityBackgroundDeliveryPath(config.session.dataDir,h.ds.session.sessionId)!;
    beginAntigravityBackgroundDelivery(path,identity,originalUuid);
    vi.advanceTimersByTime(ANTIGRAVITY_PROVIDER_DEDUP_MS-100);
    h.scope.uploadFile=vi.fn(async()=>{ vi.advanceTimersByTime(200); return 'file-key'; });
    const posts=vi.fn(async()=> 'om_card');
    await expect(h.carriers(h.ds,identity,originalUuid,posts,()=>true,true)).rejects.toThrow(/dedup/);
    expect(posts.mock.calls).toHaveLength(1);
    expect(readAntigravityBackgroundDelivery(path,identity)?.status).not.toBe('delivered');
  });

  it('stops an older preview after the final has taken retry ownership', async () => {
    const h=carrierScope(); const posts=vi.fn(async()=> 'om_card');
    let release!:()=>void;
    let oldCalls=0;
    const oldPost=vi.fn(async()=>{if(++oldCalls===1)await new Promise<void>(r=>{release=r;});return 'om_card';});
    const old=h.carriers(h.ds,identity,originalUuid,oldPost,()=>true,false).catch(error=>error);
    await Promise.resolve();
    vi.advanceTimersByTime(ANTIGRAVITY_PREVIEW_WAIT_MS);
    await h.carriers(h.ds,identity,originalUuid,posts,()=>true,true);
    release();
    // A completed final already proves delivery; an obsolete preview may return
    // that receipt or reject, but must never post another attachment.
    await old.catch(()=>undefined);
    expect(oldPost.mock.calls).toHaveLength(1);
    expect(posts.mock.calls).toHaveLength(2);
  });

  it.each([false,true])('uses actual final pipeline card/file keys after ACK loss; adopt=%s',async adopted=>{
    const ds=agyDs(); if(adopted)ds.adoptedFrom={...makeDs().adoptedFrom!,cliId:'antigravity'};
    const text='Report body. '.repeat(650)+(adopted?'\nBOTMUX_NOTHING_TO_SEND':'');
    const id={...identity,text}; const path=antigravityBackgroundDeliveryPath(config.session.dataDir,ds.session.sessionId)!;
    beginAntigravityBackgroundDelivery(path,id,originalUuid);
    vi.advanceTimersByTime(ANTIGRAVITY_PREVIEW_WAIT_MS);
    const sessionReply=vi.fn(async (_anchor:string,_body:string,kind:string)=>kind==='file'?'om_file':'om_card');
    initWorkerPool({sessionReply,getSessionWorkingDir:()=>'/tmp',getActiveCount:()=>1,closeSession:vi.fn()});
    const complete=vi.fn();
    const {__testOnly_deliverFinalOutput:deliver}=await import('../src/core/worker-pool.js');
    deliver(ds,{type:'final_output',sessionId:ds.session.sessionId,turnId:identity.turnId,lastUuid:'native-final',content:text,antigravityBackgroundReplyUuid:originalUuid},'adversarial',0,complete);
    await vi.advanceTimersByTimeAsync(100);
    const {absorbedReplyUuid}=await import('../src/core/worker-pool.js');
    expect(sessionReply.mock.calls.map((call:any[])=>[call[2],call[5]?.uuid])).toEqual([
      ['interactive',absorbedReplyUuid(ds.session.sessionId,identity.turnId,originalUuid)],
      ['file',absorbedReplyUuid(ds.session.sessionId,identity.turnId,originalUuid+':file')],
    ]);
    await vi.waitFor(()=>expect(complete).toHaveBeenCalledWith(true,'om_card'));
    expect(readAntigravityBackgroundDelivery(path,id)?.status).toBe('delivered');
    expect(uploadReplyFile.mock.calls.at(-1)?.[1].bytes.toString('utf8')).toBe(text);
  });

  it.each([false, true])('records the actual recovered interactive carrier with adaptive=%s', async adaptiveReplies => {
    const ds = agyDs();
    getBot('app_test').config.adaptiveReplies = adaptiveReplies;
    const sessionReply = vi.fn(async () => 'om_background');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
    deliver(ds, { type: 'final_output', sessionId: ds.session.sessionId, turnId: identity.turnId,
      lastUuid: 'background-final', content: identity.text, antigravityBackgroundReplyUuid: originalUuid }, 'probe', 0);
    await vi.advanceTimersByTimeAsync(100);
    expect(sessionReply.mock.calls[0][2]).toBe('interactive');
    expect(ds.turnTerminalCarriers?.get(identity.turnId)?.kind).toBe('standard_reply_card');
  });
});
