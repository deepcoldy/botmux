// 非文本断言：执行真实新话题初始化及调用链，不按源码字符串判断身份。
import { describe, it } from 'vitest';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { sessionCliPathOverride } from '../src/core/cli-selection-snapshot.js';
import { bindSessionWorkingDir } from '../src/core/session-working-dir.js';
import { executionDisplayTurnId } from '../src/core/session-execution-activity.js';
import { retainQueuedActivationRawInput } from '../src/core/pending-repo-journal.js';
import * as pendingOpeningStop from '../src/core/pending-opening-stop.js';
import { resolveQueuedActivationEffectiveTurn } from '../src/services/queued-activation-reconcile.js';
import { resolveBotToBotSerialInput } from '../src/core/bot-to-bot-serial-input.js';
import { codexAppAdmissionPolicy } from '../src/utils/codex-app-steerable.js';
function stripTypeScriptTypes(source: string, _options?: unknown) {
  return ts.transpileModule(source, {compilerOptions: {target: ts.ScriptTarget.ES2022}}).outputText;
}
import { basename, join } from 'node:path';
import assert from 'node:assert/strict';

// Execute the real three-function chain. Only its infrastructure dependencies
// are stubbed. This harness does not load a daemon, spawn a worker, or read credentials.
const sourceRoot = process.cwd();
const card = readFileSync(join(sourceRoot, 'src/im/lark/card-handler.ts'), 'utf8');
const daemon = readFileSync(join(sourceRoot, 'src/daemon.ts'), 'utf8');
function extract(source: string, name: string) {
  const start = source.search(new RegExp('(?:export )?(?:async )?function ' + name + '\\('));
  assert(start >= 0, name + ' function exists');
  const end = source.indexOf('\n}\n', start);
  assert(end > start, name + ' closing boundary exists');
  return source.slice(start, end + 3).replace(/^export /, '');
}
function compile(source: string, name: string, deps: Record<string, any>) {
  return new Function('deps', 'with(deps){' + stripTypeScriptTypes(source, { mode: 'transform' }) + ';return ' + name + ';}')(deps);
}

const worker = readFileSync(join(sourceRoot, 'src/worker.ts'), 'utf8');
const pool = readFileSync(join(sourceRoot, 'src/core/worker-pool.ts'), 'utf8');
const ipc = readFileSync(join(sourceRoot, 'src/core/dashboard-ipc-server.ts'), 'utf8');
const gateway = readFileSync(join(sourceRoot, 'src/core/gateway-turn-caller.ts'), 'utf8');
const dsLiteralStart = daemon.indexOf('  const ds: DaemonSession = {', daemon.indexOf('const initialTurnTitle = (messageListener?.replyCardTitle'));
assert(dsLiteralStart > 0);
// The steer policy is computed into `openingSteer` immediately above the ds
// literal (codex-app substitute scope); include that real statement so the
// executed slice stays self-contained. Callers may still stub the policy seam.
const openingSteerStart = daemon.lastIndexOf('  const openingSteer = codexAppAdmissionPolicy(', dsLiteralStart);
const dsStart = openingSteerStart > 0 ? openingSteerStart : dsLiteralStart;
const dsSource = daemon.slice(dsStart, daemon.indexOf('\n  };', dsLiteralStart) + 5);
const newTopic = new Function('deps', 'var codexAppAdmissionPolicy = deps.codexAppAdmissionPolicy || function () { return {}; };'
  + 'with(deps){' + stripTypeScriptTypes(dsSource, { mode: 'transform' }) + '; return ds;}');
// handleThreadReplyAdmitted auto-create literal (a message landing without a
// live session builds THIS session; its auto-worktree deferred fork can only
// read the caller off the ds literal, exactly like the new-topic twin above).
const acStart = daemon.indexOf('  const newDs: DaemonSession = {');
assert(acStart > 0);
const acSource = daemon.slice(acStart, daemon.indexOf('\n    };', acStart) + 7);
assert(acSource.includes('pendingSender: autoCreateSender'));
const autoCreate = new Function('deps', 'with(deps){' + stripTypeScriptTypes(acSource, { mode: 'transform' }) + '; return newDs;}');
const initStart = pool.indexOf('  const initTrustedCaller = promptPayload.trustedCaller');
const initSource = pool.slice(initStart, pool.indexOf(';', initStart) + 1);
const initCaller = new Function('promptPayload', 'resumeOrTurnId', initSource + '; return initTrustedCaller;');
const authority = compile(extract(worker, 'turnAuthorityIdentity'), 'turnAuthorityIdentity', {});
// Indentation-agnostic anchors: the live send() call gains nesting levels as
// worker.ts refactors, and a fixed-column slice would overrun into the
// following finally block and fail to parse. Match the call by its wire type
// and the first line-closing `});` at any indentation.
const managedOriginSendIndex = worker.indexOf("type: 'managed_turn_origin'");
const pubStart = worker.lastIndexOf('send({', managedOriginSendIndex);
const pubEndMatch = worker.slice(pubStart).match(/\n\s*\}\);/);
assert(pubEndMatch, 'managed_turn_origin send call boundary exists');
const publication = worker.slice(pubStart, pubStart + pubEndMatch.index! + pubEndMatch[0].length);
const publish = new Function('deps', 'with(deps){' + publication + ';}');
const originCallerStart = pool.indexOf('        const callerOpenId = msg.trustedCaller !== undefined');
const originCallerSource = pool.slice(originCallerStart, pool.indexOf(';', originCallerStart) + 1);
const originCaller = new Function('msg', 'ds', 'currentGatewayCallerOpenId', originCallerSource + '; return callerOpenId;');
const gatewayCaller = compile(extract(gateway, 'currentGatewayCallerOpenId'), 'currentGatewayCallerOpenId', {
  pickTurnReplyTarget: (session, turnId) => session.replyTargets?.[turnId],
});
const gateStart = ipc.indexOf('  const sender = delegated?.targetOpenId ?? originSender;');
const gateSource = ipc.slice(gateStart, ipc.indexOf('  const cached =', gateStart));
const AsyncFunction = (async () => {}).constructor as FunctionConstructor;
// No session principal in these fixtures: a callerless turn keeps the refusal.
const larkSenderGate = new AsyncFunction('delegated', 'originSender', 'jsonRes', 'res', 'ephemeralWorkflow', 'sessionPrincipalLarkUser',
  gateSource + '; return {status:200,sender};');
const callerSource = extract(daemon, 'startAutoWorktreePending');

const helperSource = extract(card, 'runAutoWorktreeCommit');
const commitSource = extract(card, 'commitRepoSelection');
const noop = () => {};
// These identity fixtures open plain-text turns without inline mentions.
const openingPostMention = () => undefined;

async function runCase(name: string, options: Record<string, any> = {}) {
  const events: string[] = [], errors: string[] = [];
  let completion: Promise<void> | undefined, decisionCheck: Promise<void> | undefined, prepared = false;
  let releasePreparation!: () => void, enteredPreparation!: () => void;
  const gate = new Promise<void>(resolve => { releasePreparation = resolve; });
  const entered = new Promise<void>(resolve => { enteredPreparation = resolve; });
  let turnId = 'first-turn';
  let senderId = options.senderId ?? 'ou_real_sender';
  const verifiedCaller = options.anonymous && !options.replaceOpening ? undefined : {requestLarkAppId:'test-app', requestUserOpenId:senderId, senderType:'user'};
  const ds = options.autoCreate ? autoCreate({
    openingPostMention,
    session: {sessionId:'test-session', status:'active', cliId:'codex', createdAt:new Date().toISOString(),
      replyTargets: {[turnId]: {senderOpenId:'ou_real_sender'}}},
    larkAppId:'test-app', autoCreateChatId:'test-chat', autoCreateChatType:'p2p', scope:'thread', now:Date.now(),
    cliVersionCache:new Map(),cliRuntimeVersionKey:()=>'',botCfg:{},pinnedWorkingDir:'/test/base',autoWt:true,
    promptContent:options.replaceOpening ? '' : 'new ticket',
    parsed:{messageId:turnId, senderType:'user', mentions:[], content:options.replaceOpening ? '' : 'new ticket'},
    codexAppApplicationContext:undefined,codexAppMessageContext:undefined,attachments:[],downloadRefusals:undefined,
    substituteTrigger:undefined,shouldSendSubstituteControlCard:false,
    autoCreateSender:{openId:'ou_real_sender',type:'user'},steerPolicy:{},
    autoCreateAcceptedInput:undefined,
    autoCreateRuntimeRoutingAnchor:options.runtimeRoutingAnchor,
    // The sliced newDs literal reads the hoisted `autoCreateTitle` local (shared
    // with createSession / currentTurnTitle / startAutoWorktreePending). The eval
    // only binds this fixture's deps, so supply the same truncated title derived
    // from the fixture parsed.content (the two auto-create cases use no opening
    // replacement and no forward seed).
    autoCreateTitle:(options.replaceOpening ? '' : 'new ticket').substring(0, 50),
    ownerOpenId:'ou_real_sender',
    isBareForceTopic:false,
    threadTrustedCaller:verifiedCaller,
  }) : newTopic({
    openingPostMention,
    session: {sessionId:'test-session', status:'active', cliId:'codex', createdAt:new Date().toISOString(),
      replyTargets: {[turnId]: {senderOpenId:'ou_real_sender'}}},
    larkAppId:'test-app',chatId:'test-chat',chatType:'p2p',scope:'thread',now:Date.now(),
    cliVersionCache:new Map(),cliRuntimeVersionKey:()=>'',botCfg:{},pinnedWorkingDir:'/test/base',autoWt:true,
    promptContent:options.replaceOpening ? '' : 'new ticket',replyAnchorId:turnId,anchor:'root-message',codexAppVisibleText:undefined,
    codexAppApplicationContext:undefined,codexAppMessageContext:undefined,attachments:[],memory:{body:"",images:[]},refusals:undefined,
    parsed:{senderType:'user',mentions:[]},substituteTrigger:undefined,shouldSendSubstituteControlCard:false,
    newTopicSender:{openId:'ou_real_sender'},computeCodexAppSteerable:()=>false,isKnownPeerBot:()=>false,
    config:{session:{dataDir:'/not-used'}},senderOpenId:'ou_real_sender',isBotSenderType:false,
    botSteerDirective:{requested:false},newTopicGrill:undefined,messageListener:undefined,ctx:{},
    ownerOpenIdForSession:'ou_real_sender',initialTurnTitle:'test',topicSpec:undefined,
    isBareForceTopic:false,
    trustedCaller:verifiedCaller,
    // The sliced new-topic ds literal builds the Codex App steer facts with the
    // bot-to-bot serial policy (PR #4762 wiring). The eval runs the real pure
    // resolver; the global reader is stubbed to an empty layer (the fixture
    // supplies botCfg={}), so the effective default is ON.
    resolveBotToBotSerialInput,
    readGlobalConfig: () => ({}),
  });
  assert(Number.isFinite(ds.pendingPromptEnqueuedAt), 'opening admission records its queue timestamp');
  assert.equal(ds.runtimeRoutingAnchor, options.runtimeRoutingAnchor, 'auto-create keeps the runtime routing slot');
  assert.equal(gatewayCaller(ds,turnId),'ou_real_sender','exact reply target knows sender before worker publication');
  // Caller must come from the real initializer, never from the fixture.

  const activeSessions = new Map([['test-key', ds]]);
  const prepareTurnCliIdentity = async (session: any, actualTurnId: string) => {
    assert.equal(session, ds);
    assert.equal(actualTurnId, turnId);
    events.push('prepare:start');
    enteredPreparation();
    if (options.delayed) await gate;
    if (options.prepareError) throw Error('identity preparation rejected');
    prepared = true;
    events.push('prepare:done');
  };
  const target = options.fallback ? '/test/base' : '/test/worktree';
  const deps: Record<string, any> = {
    // The source-sliced runAutoWorktreeCommit/commitRepoSelection reference the
    // stop-before-start state machine; provide the real pure predicates so the
    // eval harness does not drift from the production import graph.
    ...pendingOpeningStop,
    activeSessions, sessionCliPathOverride, bindSessionWorkingDir, logger: { info: noop, warn: noop, error: (message: string) => errors.push(message) }, tag: () => 'test',
    sessionReply: async () => '', prepareTurnCliIdentity,
    freezeSessionSandboxDecision: noop, getBot: () => ({ config: {}, botName: 'test', botOpenId: 'bot' }),
    // The extracted runAutoWorktreeCommit/commitRepoSelection now reference the
    // #4961 audience-redaction helpers as free variables. This harness asserts
    // caller identity, so keep redaction neutral (off / passthrough) rather than
    // dragging the real policy + bot registry into the source-slice compile.
    worktreeNoticeRedacted: () => false,
    scrubWorktreeNoticeText: (_app: string, text: string) => text,
    scrubWorktreeCardForAudience: (_app: string, _chatType: string, _sender: unknown, card: string) => card,
    attachedWorktreePaths: () => [],
    announcePendingRepoSession: noop,
    mockedWorktree: async (_app: string, _base: string, worktreeOptions: any) => {
      events.push('worktree');
      if (options.replaceOpening) {
        const start = daemon.indexOf('    if (ds.pendingRepo) {\n      const hasOpening');
        const end = daemon.indexOf('    // Initial-start compatibility path', start);
        assert(start > 0 && end > start);
        senderId = 'ou_replacement_sender';
        const replacementCaller = options.anonymous ? undefined : {
          requestLarkAppId: 'test-app', requestUserOpenId: senderId, senderType: 'user',
        };
        await compile('async function bufferOpening(){' + daemon.slice(start, end) + '}', 'bufferOpening', {
          ...pendingOpeningStop,
          openingPostMention,
          ds, promptContent:'replacement task', parsed:{messageId:'replacement-turn',content:'replacement task',mentions:[]},
          codexAppApplicationContext:undefined, codexAppMessageContext:undefined, attachments:[], downloadRefusals:undefined,
          followUpSender:{openId:senderId,type:'user'}, steerPolicy:{codexAppSteerable:true}, threadTrustedCaller:replacementCaller,
          // Ordinary replacement has no continuation; use the same caller
          // selected by the enclosing handler, including explicit absence.
          turnTrustedCaller:replacementCaller,
          stagePendingRepoSetup:(session: any, args: any)=>{session.session.pendingRepoSetup=args;},
          markIngressAdmitted:noop, recordInboundMessageAck:noop, ctxChatId:'test-chat', ctx:{}, sessionReply:async()=>'', tr:(key: string)=>key,
          localeForBot:()=> 'en',larkAppId:'test-app',anchor:'root-message',
        })();
        turnId = 'replacement-turn';
        ds.session.replyTargets[turnId] = {senderOpenId:senderId};
      }
      if (options.worktreeError) throw Error('worktree creation rejected');
      if (options.takeover) ds.pendingRepo = false;
      if (options.reuse) {
        assert.equal(typeof worktreeOptions.commitCreated, 'function');
        await worktreeOptions.commitCreated({ path: target });
      }
      return { dir: target };
    },
    localeForBot: () => 'en', t: (key: string) => key, runDetachedBotTurnAdmission: async (_app: string, fn: () => any) => fn(),
    join, existsSync: () => !options.missingSubdir, pathBasename: basename,
    sessionStore: { updateSession: noop }, AutoWorktreeFailClosedError: class extends Error {},
    activeSessionKey: () => 'test-key', withBotTurnMutation: async (_app: string, fn: () => any) => fn(),
    sessionCliId: () => ds.session.cliId, getAvailableBots: async () => [], ensureSessionWhiteboard: noop,
    buildNewTopicCliInput: () => ({ content: 'test prompt' }), plannedOpeningBackendType: () => 'pty', sessionPromptInjection: () => undefined,
    rememberLastCliInput: noop, publishAttentionPatch: noop, markInitialUserTurnPending: noop,
    // This caller-identity slice has no durable opening marker. Keep the new
    // producer-side claim neutral while allowing preparation/fork to proceed.
    claimInitialUserTurn: () => false, releaseInitialUserTurn: noop,
    markRepoCardConsumed: noop, deferRepoCardWithdraw: noop,
    // commitRepoSelection 的被 @ 回执记录（#3039）：本 harness 只验证 worktree 调用者身份，
    // 不校验静默回执；mentions 夹具恒为空，门判 false 即中性语义——把恒 false 换成真实
    // messageMentionsBot 实现后 12 例仍全绿，证明该桩不掩盖任何分支差异。
    recordTurnExplicitMention: noop, messageMentionsBot: () => false,
    forkWorker: (_session: any, _prompt: any, turn: any) => {
      events.push('fork');
      if (options.forkError) throw Error('worker fork rejected');
      const trustedCaller = initCaller(typeof _prompt === 'string' ? {content:_prompt} : _prompt, turn);
      const activeIdentity = authority({turnId:turn.turnId,trustedCaller});
      let msg: any;
      publish({activeIdentity,sessionId:'test-session',capability:{token:'fake-capability',turnId},
        policyCapability:'fake-policy',readIsolationOriginChannelId:undefined,authorityLinkRefMode:undefined,
        requestId: undefined, ackGeneration: undefined,
        send: (value: any) => {msg=value;}});
      const callerOpenId=originCaller(msg,ds,gatewayCaller);
      ds.managedTurnOrigin = {turnId, trustedCaller:msg.trustedCaller,callerOpenId};
      assert.equal(prepared,true,'existing hotfix already prepares CLI material');
      decisionCheck=(async()=>{
        const decision=await larkSenderGate(undefined,callerOpenId,(_res: any,status: number,body: any)=>({status,...body}),{},false,async()=>null);
        assert.equal(decision.status,options.anonymous?403:200);
        if(options.anonymous) assert.equal(decision.error,'No current requesting user; --as user requires their authorization');
        else assert.equal(decision.sender,senderId);
      })();
    },
  };
  deps.commitRepoSelection = compile(commitSource, 'commitRepoSelection', deps);
  let helper = helperSource.replace("await import('../../services/default-worktree.js')", '{ maybeCreateDefaultWorktree: mockedWorktree }');
  let caller = callerSource;
  if (options.dropCaller) caller = caller.replace('    prepareTurn: prepareTurnCliIdentity,\n', '');
  if (options.dropHelper) helper = helper.replace("        sessionReply: async () => '',\n        prepareTurn,", "        sessionReply: async () => '',");
  const helperFn = compile(helper, 'runAutoWorktreeCommit', deps);
  deps.runAutoWorktreeCommit = (args: any) => { completion = helperFn(args); return completion; };
  compile(caller, 'startAutoWorktreePending', deps)(ds, {
    anchor: 'root-message', baseDir: '/test/base', prompt: ds.pendingPrompt,
    ...(options.reuse ? { reuseExisting: true, worktreePath: target } : {}),
    ...(options.missingSubdir ? { targetSubdir: 'missing' } : {}),
  });
  assert(completion instanceof Promise);
  if (options.delayed) {
    await entered;
    assert.equal(events.includes('fork'), false, 'fork waits for the asynchronous preparation');
    assert.equal(ds.pendingRepo, true, 'opening remains reserved while preparation is pending');
    releasePreparation();
  }
  await completion;
  await decisionCheck;
  const shouldPrepare = !options.empty && !options.worktreeError && !options.takeover && !options.missingSubdir && !options.negative;
  const shouldFork = !options.prepareError && !options.worktreeError && !options.takeover && !options.missingSubdir;
  assert.equal(events.filter(event => event === 'prepare:start').length, shouldPrepare ? 1 : 0, name + ': preparation count');
  assert.equal(events.filter(event => event === 'fork').length, shouldFork ? 1 : 0, name + ': fork count');
  if (shouldPrepare && shouldFork) assert(events.indexOf('prepare:done') < events.indexOf('fork'));
  if (options.prepareError || options.worktreeError || options.missingSubdir || options.forkError) {
    assert.equal(ds.pendingRepo, true, 'failure keeps the session recoverable');
    assert.equal(ds.pendingPrompt, 'new ticket', 'failure retains the opening message');
    assert.equal(errors.length, 1, name + ': failure is logged');
  } else {
    assert.equal(errors.length, 0, name + ': no unexpected error');
    assert.equal(ds.pendingRepo, false);
  }
  if (options.fallback) assert.equal(ds.session.autoWorktreeFallbackDir, '/test/base');
  assert.equal(ds.worktreeCreating, false);
  assert.notEqual(ds.pendingRepoCommitInFlight, true);
  // The display identity must track the effective opening turn through the
  // empty-placeholder replacement and the thread auto-create bypass.
  assert.equal(ds.openingDisplayTurnId, turnId, name + ': opening display turn follows the effective opening');
}

describe('new topic caller through auto worktree and Lark user gateway', () => {
  it('keeps the first human caller in a new worktree', async () => {
    await runCase('fresh worktree');
  });
  it('keeps the caller when reusing a worktree', async () => {
    await runCase('reused worktree', {reuse:true});
  });
  it('keeps the caller when allowed to fall back to the base directory', async () => {
    await runCase('fallback', {fallback:true});
  });
  it('waits for identity preparation before publishing the same caller', async () => {
    await runCase('async preparation', {delayed:true});
  });
  it('uses the verified sender rather than the owner or reply target', async () => {
    await runCase('different sender', {senderId:'ou_second_sender'});
  });
  it('denies a callerless turn despite an owner and a recorded message sender', async () => {
    await runCase('callerless', {anonymous:true});
  });
  it('uses the new sender when a human fills an empty placeholder', async () => {
    await runCase('replacement human', {replaceOpening:true});
  });
  it('clears the placeholder caller when the actual opening has no trusted caller', async () => {
    await runCase('callerless replacement', {replaceOpening:true,anonymous:true});
  });
  it('does not fork when identity preparation fails', async () => {
    await runCase('preparation failure', {prepareError:true});
  });
  it('does not fork after the pending session is taken over', async () => {
    await runCase('takeover', {takeover:true});
  });
  it('keeps the first human caller when a thread reply auto-creates the session', async () => {
    await runCase('auto-create worktree', {
      autoCreate:true,
      runtimeRoutingAnchor:'om_root::personal-substitute:read-only',
    });
  });
  it('denies an auto-created turn that has no trusted caller', async () => {
    await runCase('auto-create callerless', {autoCreate:true, anonymous:true});
  });

  it('keeps a raw thread opening on its reply turn before and after dequeue', () => {
    const functionStart = daemon.indexOf('async function startInitialPassthroughSession(');
    const start = daemon.indexOf('  const ds: DaemonSession = {', functionStart);
    assert(functionStart > 0 && start > functionStart, 'raw opening literal exists');
    const source = daemon.slice(start, daemon.indexOf('\n  };', start) + 5);
    const rawOpening = new Function('deps', 'with(deps){' + stripTypeScriptTypes(source, { mode: 'transform' }) + '; return ds;}');
    const ds = rawOpening({
      session: { createdAt: new Date(0).toISOString(), rootMessageId: 'om_root' },
      larkAppId: 'test-app', chatId: 'test-chat', chatType: 'group', scope: 'thread',
      now: 1, cliVersionCache: new Map(), cliRuntimeVersionKey: () => '', botCfg: {},
      commandContent: '/compact', messageId: 'om_raw', pinnedWorkingDir: '/test/base', autoWt: false,
      initialPassthroughSender: undefined, ownerOpenId: 'ou_real_sender',
    });
    assert.equal(ds.pendingRawTurnId, 'om_raw');
    assert.equal(executionDisplayTurnId(ds), 'om_raw');
    // prompt_ready consumes the live raw pointer before raw_input is delivered.
    ds.pendingRawTurnId = undefined;
    assert.equal(executionDisplayTurnId(ds), 'om_raw');
  });

  it('aligns openingDisplayTurnId when a same-caller fold rebinds the pending turn', () => {
    // Execute the real raw / normal opening fold block from daemon.ts.
    const marker = daemon.indexOf('One deferred model prompt may fold several same-user messages together');
    assert(marker > 0, 'fold comment exists');
    const head = daemon.lastIndexOf('    if (ds.pendingRawInput) {', marker);
    const braceOpen = daemon.indexOf('{', head);
    let depth = 0, blockEnd = -1;
    for (let i = braceOpen; i < daemon.length; i++) {
      if (daemon[i] === '{') depth++;
      else if (daemon[i] === '}') {
        depth--;
        // The raw if's closing brace continues into the normal `else if` arm.
        if (depth === 0 && !/^\s*else if \(ds\.pendingTurnId\)/.test(daemon.slice(i + 1))) {
          blockEnd = i + 1; break;
        }
      }
    }
    assert(head > 0 && blockEnd > head, 'fold block extracted');
    const block = daemon.slice(head, blockEnd);
    const runFold = new Function('deps', 'with(deps){' + stripTypeScriptTypes(block, { mode: 'transform' }) + '}');

    const sameCallerDs: any = { pendingTurnId: 'om_open', openingDisplayTurnId: 'om_open', session: {} };
    runFold({ ds: sameCallerDs, parsed: { messageId: 'om_folded' }, sameInitialCaller: true });
    assert.equal(sameCallerDs.pendingTurnId, 'om_folded');
    assert.equal(sameCallerDs.openingDisplayTurnId, 'om_folded');

    // A different caller revokes authority; without a persisted fallback the
    // stale display survivor is cleared too.
    const otherCallerDs: any = { pendingTurnId: 'om_open', openingDisplayTurnId: 'om_open', session: {} };
    runFold({ ds: otherCallerDs, parsed: { messageId: 'om_other' }, sameInitialCaller: false });
    assert.equal(otherCallerDs.pendingTurnId, undefined);
    assert.equal(otherCallerDs.openingDisplayTurnId, undefined);

    const rawDs: any = {
      pendingRawInput: '/compact', pendingRawTurnId: 'om_raw_1', openingDisplayTurnId: 'om_raw_1',
      session: { rootMessageId: 'om_root', pendingRepoSetup: { turnId: 'om_raw_1', rawInput: '/compact' } },
    };
    runFold({ ds: rawDs, parsed: { messageId: 'om_raw_2' }, sameInitialCaller: true, hadBufferedFollowUps: false });
    assert.equal(rawDs.pendingRawTurnId, 'om_raw_2');
    assert.equal(rawDs.pendingFollowUpTurnId, 'om_raw_2');
    assert.equal(rawDs.openingDisplayTurnId, 'om_raw_2');
    retainQueuedActivationRawInput(rawDs.session, rawDs.pendingRawInput, rawDs.pendingRawTurnId);
    rawDs.pendingRawInput = undefined;
    rawDs.pendingRawTurnId = undefined;
    assert.equal(resolveQueuedActivationEffectiveTurn(rawDs.session).turnId, 'om_raw_2');
    assert.equal(executionDisplayTurnId(rawDs), 'om_raw_2');
    rawDs.session.queuedActivationRawInput = undefined;
    rawDs.session.queuedActivationRawTurnId = undefined;
    rawDs.session.queuedActivationTurnId = undefined;
    rawDs.session.pendingRepoSetup = undefined;
    assert.equal(executionDisplayTurnId(rawDs), 'om_raw_2');

    const sequenceDs: any = {
      pendingTurnId: 'om_A1', openingDisplayTurnId: 'om_A1',
      session: { rootMessageId: 'om_A1', pendingRepoSetup: { turnId: 'om_A1' } },
    };
    runFold({ ds: sequenceDs, parsed: { messageId: 'om_A2' }, sameInitialCaller: true });
    runFold({ ds: sequenceDs, parsed: { messageId: 'om_B' }, sameInitialCaller: false });
    const dispatchTurnId = sequenceDs.pendingTurnId ?? sequenceDs.session.pendingRepoSetup.turnId;
    assert.equal(dispatchTurnId, 'om_A1');
    assert.equal(sequenceDs.openingDisplayTurnId, 'om_A1');
    assert.equal(executionDisplayTurnId(sequenceDs), dispatchTurnId);
    sequenceDs.session.pendingRepoSetup = undefined;
    assert.equal(executionDisplayTurnId(sequenceDs), 'om_A1');

    for (const withSetup of [true, false]) {
      const ds: any = {
        pendingRawInput: '/compact', pendingRawTurnId: 'om_A1', openingDisplayTurnId: 'om_A1',
        session: {
          rootMessageId: 'om_raw_root',
          ...(withSetup ? { pendingRepoSetup: { turnId: 'om_A1', rawInput: '/compact' } } : {}),
        },
      };
      runFold({ ds, parsed: { messageId: 'om_A2' }, sameInitialCaller: true, hadBufferedFollowUps: false });
      runFold({ ds, parsed: { messageId: 'om_B' }, sameInitialCaller: false, hadBufferedFollowUps: false });
      assert.equal(ds.pendingRawTurnId, undefined);
      assert.equal(ds.openingDisplayTurnId, withSetup ? 'om_A1' : undefined);
      retainQueuedActivationRawInput(ds.session, ds.pendingRawInput, ds.pendingRawTurnId);
      ds.pendingRawInput = undefined;
      const effective = resolveQueuedActivationEffectiveTurn(ds.session).turnId;
      assert.equal(effective, withSetup ? 'om_A1' : undefined);
      assert.equal(executionDisplayTurnId(ds), effective ?? 'om_raw_root');
      ds.session.queuedActivationRawInput = undefined;
      ds.session.queuedActivationRawTurnId = undefined;
      ds.session.queuedActivationTurnId = undefined;
      ds.session.pendingRepoSetup = undefined;
      assert.equal(executionDisplayTurnId(ds), effective ?? 'om_raw_root');
    }
  });
});

// 行为断言（非文本断言）：这里执行的是从 src/daemon.ts 抽出的真实新话题
// ds 字面量表达式（与上面 12 个用例同一 harness，含其上方的 openingSteer
// 策略计算），只把 codexAppAdmissionPolicy 换成捕获桩、全局读取换成空层；
// 钉住 PR #4762 在新话题入口把三态配置解析结果接到 allowForeignBotSteer
// 传参。把生产调用点传参固定为 false 时本块咬红。
describe('PR #4762 new-topic ds literal — bot-to-bot switch wiring into Codex App steer facts', () => {
  function evalNewTopicWithSteerCapture(botCfg: Record<string, unknown>) {
    const captured: any[] = [];
    const ds = newTopic({
      openingPostMention,
      session: {sessionId:'test-session', status:'active', cliId:'codex', createdAt:new Date().toISOString(),
        replyTargets: { firstTurn: { senderOpenId:'ou_real_sender' } }},
      larkAppId:'test-app',chatId:'test-chat',chatType:'p2p',scope:'thread',now:Date.now(),
      cliVersionCache:new Map(),cliRuntimeVersionKey:()=>'',botCfg,pinnedWorkingDir:'/test/base',autoWt:true,
      promptContent:'new ticket',replyAnchorId:'firstTurn',anchor:'firstTurn',codexAppVisibleText:undefined,
      codexAppApplicationContext:undefined,codexAppMessageContext:undefined,attachments:[],memory:{body:"",images:[]},refusals:undefined,
      parsed:{senderType:'user',mentions:[]},substituteTrigger:undefined,shouldSendSubstituteControlCard:false,
      newTopicSender:{openId:'ou_real_sender'},
      codexAppAdmissionPolicy:(facts:any)=>{ captured.push(facts); return { codexAppSteerable: false }; },
      isKnownPeerBot:()=>false,
      config:{session:{dataDir:'/not-used'}},senderOpenId:'ou_real_sender',isBotSenderType:false,
      botSteerDirective:{requested:false},newTopicGrill:undefined,messageListener:undefined,ctx:{},
      ownerOpenIdForSession:'ou_real_sender',initialTurnTitle:'test',topicSpec:undefined,
    isBareForceTopic:false,
      trustedCaller:{requestLarkAppId:'test-app',requestUserOpenId:'ou_real_sender',senderType:'user'},
      resolveBotToBotSerialInput,
      readGlobalConfig:()=>({}),
    });
    return { ds, facts: captured[0] as Record<string, unknown> };
  }

  it('passes allowForeignBotSteer=true when the per-bot switch is explicitly OFF', () => {
    const { facts } = evalNewTopicWithSteerCapture({ botToBotSerialInput: false });
    assert.equal(facts.allowForeignBotSteer, true);
  });

  it('defaults allowForeignBotSteer=false when no layer configures the switch (legacy ON)', () => {
    const { facts } = evalNewTopicWithSteerCapture({});
    assert.equal(facts.allowForeignBotSteer, false);
  });

  it.each([undefined, false, true])('scopes new substitute turns only when opted in (%s)', enabled => {
    const key = '["ou_alice",null,"ou_owner",null,null]';
    const ds = newTopic({
      openingPostMention,
      session: {sessionId:'test-session', status:'active', cliId:'codex-app', createdAt:new Date().toISOString(),
        replyTargets: { firstTurn: { senderOpenId:'ou_alice' } }},
      larkAppId:'test-app',chatId:'test-chat',chatType:'group',scope:'thread',now:Date.now(),
      cliVersionCache:new Map(),cliRuntimeVersionKey:()=>'',botCfg:{codexAppSubstituteSteer:enabled},pinnedWorkingDir:'/test/base',autoWt:true,
      promptContent:'@owner 继续',replyAnchorId:'firstTurn',anchor:'firstTurn',codexAppVisibleText:undefined,
      codexAppApplicationContext:undefined,codexAppMessageContext:undefined,attachments:[],memory:{body:"",images:[]},refusals:undefined,
      parsed:{senderType:'user',mentions:[]},
      substituteTrigger:{ target: { openId: 'ou_owner' }, observedMention: { openId: 'ou_owner' } },shouldSendSubstituteControlCard:false,
      newTopicSender:{openId:'ou_alice'},
      codexAppAdmissionPolicy,
      isKnownPeerBot:()=>false,
      config:{session:{dataDir:'/not-used'}},senderOpenId:'ou_alice',isBotSenderType:false,
      botSteerDirective:{requested:false},newTopicGrill:undefined,messageListener:undefined,ctx:{},
      ownerOpenIdForSession:'ou_owner',initialTurnTitle:'test',topicSpec:undefined,
      isBareForceTopic:false,
      trustedCaller:{requestLarkAppId:'test-app',requestUserOpenId:'ou_alice',senderType:'user'},
      resolveBotToBotSerialInput,
      readGlobalConfig:()=>({}),
    });
    assert.equal(ds.pendingCodexAppSubstituteKey, enabled ? key : undefined);
    assert.equal(ds.pendingCodexAppSteerable, undefined);
  });
});
