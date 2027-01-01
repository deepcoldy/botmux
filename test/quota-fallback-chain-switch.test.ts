/**
 * Same-bot quota fallback chain switch: which limits it takes over, what the
 * next CLI/model launches with, and that the interrupted request continues as
 * the original sender at the original destination.
 *
 * Worker lifecycle and the session store are mocked at the module boundary,
 * like the failure card's retry tests; the bot registry is real.
 */
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const killWorkerMock = vi.fn();
const forkWorkerMock = vi.fn((..._args: any[]) => true);
const prepareMock = vi.fn(async (..._args: any[]) => {});
const waitExitMock = vi.fn((worker: any) => new Promise(resolve => worker.once('exit', () => resolve(true))));
const destroyPaneMock = vi.fn();
const resolveTranscriptMock = vi.fn();
let activeDs: any;

vi.mock('../src/core/worker-pool.js', () => ({
  killWorker: (ds: any) => {
    killWorkerMock(ds);
    const worker = ds.worker;
    ds.worker = null;
    queueMicrotask(() => worker?.emit('exit', 0));
  },
  forkWorker: (...a: any[]) => forkWorkerMock(...a),
  prepareFailedTurnRecoveryIdentity: (...a: any[]) => prepareMock(...a),
  destroyLivePaneBeforeRestart: (...a: any[]) => destroyPaneMock(...a),
  findActiveBySessionId: () => activeDs,
  isSessionRestartInFlight: () => false,
  isSessionTransferring: () => false,
  WORKER_SIGKILL_BACKSTOP_MS: 7_000,
  waitForWorkerExit: (worker: any) => waitExitMock(worker),
}));
vi.mock('../src/core/session-manager.js', () => ({
  buildNewTopicCliInput: (prompt: string, _sid: string, cliId: string, _cliPath?: string, attachments?: any[]) => ({
    content: `<opening ${cliId}>${prompt}${attachments?.map(attachment => `\n${attachment.path}`).join('') ?? ''}`,
    ...(attachments?.length ? { attachments } : {}),
  }),
  buildFollowUpCliInput: (prompt: string) => ({ content: `<follow-up>${prompt}` }),
  persistStreamCardState: () => {},
  rememberLastCliInput: (ds: any, userPrompt: string, input: any, turnId: string) => {
    ds.lastUserPrompt = userPrompt;
    ds.lastCliInput = input.content;
    ds.lastCliInputTurnId = turnId;
    ds.session.lastUserPrompt = userPrompt;
    ds.session.lastCliInput = input.content;
    ds.session.lastCliInputTurnId = turnId;
    if (input.attachments?.length) ds.session.lastAttachments = structuredClone(input.attachments);
    else delete ds.session.lastAttachments;
  },
}));
const recoverMock = vi.fn(async (..._args: any[]): Promise<any> => ({ ok: true, state: 'accepted', turnId: 'bmx-recovery-1' }));
vi.mock('../src/core/failed-turn-recovery.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/failed-turn-recovery.js')>(),
  recoverFailedTurn: (...a: any[]) => recoverMock(...a),
}));
vi.mock('../src/services/session-store.js', () => ({ updateSession: () => {} }));
vi.mock('../src/services/transcript-resolver.js', () => ({
  resolveSessionTranscriptPath: (...args: any[]) => resolveTranscriptMock(...args),
}));
vi.mock('../src/core/session-mutation-guard.js', () => ({ hasProtectedSessionMutationOwnership: () => false }));
vi.mock('../src/im/lark/event-dispatcher.js', () => ({ canTalk: () => true, canOperate: () => true }));

import { registerBot } from '../src/bot-registry.js';
import { withBotTurnMutation } from '../src/core/bot-turn-mutation-gate.js';
import { cancelQuotaFallbackChainSwitch } from '../src/core/quota-fallback-switch-cancel.js';
import {
  QUOTA_FALLBACK_SAME_CLI_RETRIES,
  QUOTA_FALLBACK_TURN_PREFIX,
  startQuotaFallbackChainSwitch,
} from '../src/core/quota-fallback-chain-switch.js';
import { STATED_RESET_EXHAUSTED_MIN_WAIT_MS } from '../src/utils/cli-usage-limit.js';

const APP = 'cli_chainsource';
const TURN = 'om_interrupted';
const HUMAN = 'ou_human';

function fakeWorker(): any {
  const worker = new EventEmitter() as any;
  worker.killed = false;
  worker.exitCode = null;
  worker.signalCode = null;
  return worker;
}

function makeDs(overrides: Record<string, any> = {}, session: Record<string, any> = {}): any {
  const worker = fakeWorker();
  return {
    larkAppId: APP,
    chatId: 'oc_chat',
    chatType: 'group',
    scope: 'thread',
    worker,
    hasHistory: true,
    lastCliInputTurnId: TURN,
    lastUserPrompt: '把登录页的报错修掉',
    activeInteractiveTurn: {
      turnId: TURN,
      caller: { requestUserOpenId: HUMAN, requestLarkAppId: APP, senderType: 'user' },
      userPrompt: '把登录页的报错修掉',
    },
    session: {
      sessionId: 'sess-chain',
      chatId: 'oc_chat',
      rootMessageId: 'om_root',
      status: 'active',
      ownerOpenId: 'ou_owner',
      cliId: 'claude-code',
      model: 'claude-opus-5-5',
      cliSessionId: 'claude-native-1',
      agentFrozen: true,
      replyTargets: {
        [TURN]: { rootMessageId: 'om_root', senderOpenId: HUMAN, participants: [{ openId: HUMAN, isBot: false }], updatedAt: '2026-11-23T00:00:00.000Z' },
      },
      ...session,
    },
    ...overrides,
  };
}

function trigger(ds: any, kind: 'usage' | 'rate' | 'refusal' = 'rate', transient = false) {
  const reply = vi.fn(async (_text: string) => 'om_notice');
  const fallThrough = vi.fn();
  return { reply, fallThrough, args: { kind, transient, sourceTurnId: TURN, worker: ds.worker, reply, fallThrough } };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise(resolve => setTimeout(resolve, 0));
}

describe('quota fallback chain switch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resolveTranscriptMock.mockReset();
    resolveTranscriptMock.mockReturnValue(null);
    forkWorkerMock.mockImplementation(() => true);
    prepareMock.mockImplementation(async () => {});
    waitExitMock.mockImplementation((worker: any) => new Promise(resolve => worker.once('exit', () => resolve(true))));
    registerBot({
      larkAppId: APP,
      larkAppSecret: 'secret',
      cliId: 'claude-code',
      model: 'claude-opus-5-5',
      allowedUsers: ['ou_owner'],
      env: { ANTHROPIC_BASE_URL: 'https://relay.example' },
      quotaFallbackChain: {
        enabled: true,
        kinds: ['usage', 'rate'],
        steps: [{ cliId: 'traex', model: 'GPT-6.1-Sol' }, { cliId: 'traex', model: 'DeepSeek-V4.1-Flash' }],
      },
    } as any);
  });

  it('moves a Claude session to a fresh TraeX conversation with a handoff of the interrupted request', async () => {
    const ds = makeDs({}, {
      compactRoleReceipt: { cliId: 'claude-code', nativeId: 'claude-native-1', count: 4 },
      deliveredPromptCatalog: {
        cliId: 'claude-code', cliSessionId: 'claude-native-1', skillCatalogFingerprint: 'skill-old',
      },
      pendingSharedResumeImport: 'claude-native-1',
      pendingSharedResumeImportGeneration: 7,
      pendingSharedResumeImportPrevious: {
        workingDir: '/old/repo',
        hasHistory: true,
        pendingSharedResumeImport: 'claude-native-1',
        projectRouteRevision: 7,
      },
    });
    activeDs = ds;
    const { reply, fallThrough, args } = trigger(ds);
    expect(startQuotaFallbackChainSwitch(ds, args)).toBe(true);
    expect(reply).not.toHaveBeenCalled();
    await settle();

    expect(killWorkerMock).toHaveBeenCalledTimes(1);
    expect(destroyPaneMock).toHaveBeenCalledTimes(1);
    expect(forkWorkerMock).toHaveBeenCalledTimes(1);
    const [forkedDs, input, opts] = forkWorkerMock.mock.calls[0]!;
    expect(forkedDs).toBe(ds);
    expect(input.content).toMatch(/^<opening traex>/);
    expect(input.content).toContain('botmux history');
    expect(input.content).toContain('把登录页的报错修掉');
    expect(opts).toMatchObject({ resume: false, atMostOnce: true, trustedCaller: { requestUserOpenId: HUMAN, source: 'failed_turn_recovery' } });
    expect(opts.turnId.startsWith(QUOTA_FALLBACK_TURN_PREFIX)).toBe(true);

    expect(ds.session.quotaFallback).toEqual({ step: 1, cliId: 'traex', model: 'GPT-6.1-Sol' });
    expect(ds.session.compactRoleReceipt).toBeUndefined();
    expect(ds.session.cliLaunchSnapshot).toMatchObject({ state: 'pending', cliId: 'traex', model: 'GPT-6.1-Sol' });
    expect(ds.session.cliSessionId).toBeUndefined();
    expect(ds.session.deliveredPromptCatalog).toBeUndefined();
    expect(ds.session.pendingSharedResumeImport).toBeUndefined();
    expect(ds.session.pendingSharedResumeImportGeneration).toBeUndefined();
    // The pre-import lineage snapshot belongs to the abandoned CLI conversation;
    // a fresh-CLI switch must drop it so a later callback-less fork cannot
    // mis-settle the stale snapshot (spurious success / corrupting rollback).
    expect(ds.session.pendingSharedResumeImportPrevious).toBeUndefined();
    expect(ds.hasHistory).toBe(false);
    expect(ds.session.replyTargets[opts.turnId]).toMatchObject({ rootMessageId: 'om_root', senderOpenId: HUMAN });
    expect(ds.session.failedTurnRecovery).toMatchObject({ originalTurnId: TURN, turnId: opts.turnId });
    expect(prepareMock).toHaveBeenCalledWith(ds, opts.turnId);
    expect(ds.lastCliInputTurnId).toBe(opts.turnId);
    expect(ds.quotaFallbackChainSwitching).toBe(false);
    expect(reply).toHaveBeenCalledTimes(1);
    expect(reply.mock.calls[0]![0]).toContain('TRAE · GPT-6.1-Sol');
    expect(fallThrough).not.toHaveBeenCalled();
  });

  it('includes a resolved transcript only when its kind carries conversation history', async () => {
    const transcriptPath = '/tmp/claude/native-session.jsonl';
    resolveTranscriptMock.mockReturnValue({ path: transcriptPath, kind: 'claude' });
    const ds = makeDs();
    activeDs = ds;
    expect(startQuotaFallbackChainSwitch(ds, trigger(ds).args)).toBe(true);
    await settle();

    const [, input] = forkWorkerMock.mock.calls[0]!;
    expect(input.content).toContain(transcriptPath);
  });

  it('includes qoder-jsonl native transcript path on cross-CLI quota fallback from qodercli', async () => {
    registerBot({
      larkAppId: APP, larkAppSecret: 'secret', cliId: 'qodercli', model: 'smodel', allowedUsers: ['ou_owner'],
      quotaFallbackChain: { enabled: true, kinds: ['usage', 'rate'], steps: [{ cliId: 'traex', model: 'GPT-6.1-Sol' }] },
    } as any);
    const transcriptPath = '/tmp/qoder/projects/demo/qoder-native-1.jsonl';
    resolveTranscriptMock.mockReturnValue({ path: transcriptPath, kind: 'qoder-jsonl' });
    const ds = makeDs({}, { cliId: 'qodercli', model: 'smodel', cliSessionId: 'qoder-native-1' });
    activeDs = ds;
    expect(startQuotaFallbackChainSwitch(ds, trigger(ds).args)).toBe(true);
    await settle();

    const [, input] = forkWorkerMock.mock.calls[0]!;
    expect(input.content).toContain(transcriptPath);
  });

  it.each([
    { cliId: 'atomcode', kind: 'atomcode', path: '/tmp/atomcode/session.index' },
    { cliId: 'minimax', kind: 'minimax', path: '/tmp/minimax/runtime-state.sqlite' },
    { cliId: 'claude-code', kind: 'future-usage-store', path: '/tmp/future/usage.db' },
  ])('omits $kind metadata from the conversation handoff', async ({ cliId, kind, path }) => {
    registerBot({
      larkAppId: APP, larkAppSecret: 'secret', cliId, allowedUsers: ['ou_owner'],
      quotaFallbackChain: { enabled: true, kinds: ['usage', 'rate'], steps: [{ cliId: 'traex' }] },
    } as any);
    resolveTranscriptMock.mockReturnValue({ path, kind });
    const ds = makeDs({}, { cliId, cliSessionId: 'native-session-1' });
    activeDs = ds;
    expect(startQuotaFallbackChainSwitch(ds, trigger(ds).args)).toBe(true);
    await settle();

    const [, input] = forkWorkerMock.mock.calls[0]!;
    expect(input.content).not.toContain(path);
    expect(input.content).toContain('botmux history');
  });

  it('carries the interrupted input attachments into a fresh CLI without relying on a transcript', async () => {
    const attachments = [{ type: 'image' as const, name: 'evidence.png', path: '/tmp/quota-evidence.png' }];
    const ds = makeDs({}, { lastAttachments: attachments });
    ds.lastUserPrompt = '请分析这张截图';
    ds.lastCliInput = '请分析这张截图\n<attachments><image n="1" path="/tmp/quota-evidence.png" /></attachments>';
    activeDs = ds;
    expect(startQuotaFallbackChainSwitch(ds, trigger(ds, 'usage').args)).toBe(true);
    await settle();

    const [, input] = forkWorkerMock.mock.calls[0]!;
    expect(input.attachments).toEqual(attachments);
    expect(input.content).toContain('/tmp/quota-evidence.png');
  });

  it('keeps attachments through a same-CLI hop for a later fresh-CLI hop', async () => {
    const attachments = [{ type: 'image' as const, name: 'evidence.png', path: '/tmp/evidence.png' }];
    registerBot({
      larkAppId: APP, larkAppSecret: 'secret', cliId: 'traex', model: 'model-A', allowedUsers: ['ou_owner'],
      quotaFallbackChain: {
        enabled: true, kinds: ['usage', 'rate'],
        steps: [{ cliId: 'traex', model: 'model-B' }, { cliId: 'codex', model: 'gpt-5.5' }],
      },
    } as any);
    const ds = makeDs({}, {
      cliId: 'traex', model: 'model-A', cliSessionId: 'traex-native-1', lastAttachments: attachments,
    });
    activeDs = ds;
    expect(startQuotaFallbackChainSwitch(ds, trigger(ds, 'usage').args)).toBe(true);
    await settle();
    const firstTurnId = forkWorkerMock.mock.calls[0]![2].turnId;
    expect(ds.session.quotaFallback).toMatchObject({ step: 1, cliId: 'traex', model: 'model-B' });
    expect(ds.session.lastAttachments).toEqual(attachments);

    ds.worker = fakeWorker();
    const second = trigger(ds, 'usage');
    expect(startQuotaFallbackChainSwitch(ds, { ...second.args, sourceTurnId: firstTurnId })).toBe(true);
    await settle();
    const [, input] = forkWorkerMock.mock.calls[1]!;
    expect(input.attachments).toEqual(attachments);
    expect(input.content).toContain('/tmp/evidence.png');
    expect(input.content).toContain('TRAE · model-B');
  });

  it('uses the authenticated caller recorded for a scheduled TraeX terminal', async () => {
    const caller = {
      requestUserOpenId: HUMAN, requestLarkAppId: APP, senderType: 'user' as const,
      source: 'schedule_creator' as const, taskId: 'scheduled-quota-task',
    };
    const ds = makeDs({}, {
      cliId: 'traex', model: 'GPT-6.1-Sol', cliSessionId: 'traex-thread-1',
      cliLaunchSnapshot: { version: 1, state: 'resolved', entryId: 'traex', cliId: 'traex', model: 'GPT-6.1-Sol' },
      quotaFallback: { step: 1, cliId: 'traex', model: 'GPT-6.1-Sol' },
    });
    // Terminal processing has released the live caller before chain admission.
    ds.activeInteractiveTurn = undefined;
    ds.scheduledTurnCallers = undefined;
    ds.session.replyTargets[TURN].participants = [];
    ds.session.lastFailedTurn = {
      turnId: TURN, failedAt: '2026-11-24T00:00:00.000Z', status: 'failed', retryCount: 0,
      userPrompt: ds.lastUserPrompt, cliInput: ds.lastUserPrompt, trustedCaller: caller,
    };
    activeDs = ds;
    expect(startQuotaFallbackChainSwitch(ds, trigger(ds, 'usage').args)).toBe(true);
    await settle();

    expect(forkWorkerMock).toHaveBeenCalledTimes(1);
    const [, , opts] = forkWorkerMock.mock.calls[0]!;
    expect(opts.trustedCaller).toMatchObject({ source: 'schedule_creator', taskId: 'scheduled-quota-task' });
    expect(opts.turnId).toMatch(/^schedule:scheduled-quota-task:/);
  });

  it('switches the model on the same CLI by resuming its native conversation', async () => {
    const ds = makeDs({}, {
      cliId: 'traex',
      model: 'GPT-6.1-Sol',
      cliSessionId: 'traex-thread-1',
      cliLaunchSnapshot: { version: 1, state: 'resolved', entryId: 'traex', cliId: 'traex', model: 'GPT-6.1-Sol' },
      quotaFallback: { step: 1, cliId: 'traex', model: 'GPT-6.1-Sol' },
    });
    activeDs = ds;
    const { args } = trigger(ds, 'usage');
    expect(startQuotaFallbackChainSwitch(ds, args)).toBe(true);
    await settle();

    const [, input, opts] = forkWorkerMock.mock.calls[0]!;
    expect(opts.resume).toBe(true);
    expect(input.content).toMatch(/^<follow-up>/);
    expect(input.content).not.toContain('botmux history');
    expect(ds.session.quotaFallback).toEqual({ step: 2, cliId: 'traex', model: 'DeepSeek-V4.1-Flash' });
    expect(ds.session.cliSessionId).toBe('traex-thread-1');
    expect(ds.session.cliLaunchSnapshot.state).toBe('resolved');
  });

  it('leaves the limit to the existing notice once the chain is used up', () => {
    const ds = makeDs({}, { cliId: 'traex', quotaFallback: { step: 2, cliId: 'traex', model: 'DeepSeek-V4.1-Flash' },
      cliLaunchSnapshot: { version: 1, state: 'resolved', entryId: 'traex', cliId: 'traex' } });
    activeDs = ds;
    expect(startQuotaFallbackChainSwitch(ds, trigger(ds).args)).toBe(false);
    expect(killWorkerMock).not.toHaveBeenCalled();
  });

  it.each([
    ['the limit kind is not configured', (ds: any) => {
      registerBot({ larkAppId: APP, larkAppSecret: 'secret', cliId: 'claude-code', allowedUsers: ['ou_owner'],
        quotaFallbackChain: { enabled: true, kinds: ['usage'], steps: [{ cliId: 'traex' }] } } as any);
      return ds;
    }],
    ['a newer message is already queued', (ds: any) => { ds.pendingFollowUps = ['再看下注册页']; return ds; }],
    ['the limit is not on the last input', (ds: any) => { ds.lastCliInputTurnId = 'om_other'; return ds; }],
    ['the session picked its CLI with /cli', (ds: any) => {
      ds.session.cliLaunchSnapshot = { version: 1, state: 'resolved', entryId: 'claude-code', cliId: 'claude-code' };
      return ds;
    }],
    ['an HTTP caller is waiting for the turn', (ds: any) => { ds.pendingWaitPromises = new Map([[TURN, {}]]); return ds; }],
    ['the original caller is unknown', (ds: any) => {
      ds.activeInteractiveTurn = undefined;
      ds.session.replyTargets[TURN].participants = [{ openId: HUMAN, isBot: true }];
      return ds;
    }],
  ])('does not take over when %s', (_name, prepare) => {
    const ds = prepare(makeDs());
    activeDs = ds;
    expect(startQuotaFallbackChainSwitch(ds, trigger(ds).args)).toBe(false);
    expect(killWorkerMock).not.toHaveBeenCalled();
  });

  it('keeps the worker and hands the limit back when the caller identity cannot be prepared', async () => {
    prepareMock.mockImplementation(async () => { throw new Error('identity_material_unavailable'); });
    const ds = makeDs();
    activeDs = ds;
    const { reply, fallThrough, args } = trigger(ds);
    expect(startQuotaFallbackChainSwitch(ds, args)).toBe(true);
    await settle();

    expect(killWorkerMock).not.toHaveBeenCalled();
    expect(forkWorkerMock).not.toHaveBeenCalled();
    expect(ds.session.quotaFallback).toBeUndefined();
    expect(ds.session.failedTurnRecovery).toBeUndefined();
    expect(Object.keys(ds.session.replyTargets)).toEqual([TURN]);
    expect(fallThrough).toHaveBeenCalledTimes(1);
    expect(reply).not.toHaveBeenCalled();
  });

  it('restores the previous CLI and reports the failure when the new CLI cannot start', async () => {
    // The launch may have decided the sandbox for the new CLI before it failed.
    forkWorkerMock.mockImplementation((ds: DaemonSession) => { ds.session.sandbox = true; return false; });
    const compactRoleReceipt = { cliId: 'claude-code', nativeId: 'claude-native-1', count: 4 };
    const ds = makeDs({}, { compactRoleReceipt, sandbox: false });
    activeDs = ds;
    const { reply, fallThrough, args } = trigger(ds);
    expect(startQuotaFallbackChainSwitch(ds, args)).toBe(true);
    await settle();

    expect(killWorkerMock).toHaveBeenCalledTimes(1);
    expect(ds.session).toMatchObject({ cliId: 'claude-code', cliSessionId: 'claude-native-1', model: 'claude-opus-5-5' });
    expect(ds.session.compactRoleReceipt).toEqual(compactRoleReceipt);
    expect(ds.session.sandbox).toBe(false);
    expect(ds.session.cliLaunchSnapshot).toBeUndefined();
    expect(ds.session.quotaFallback).toBeUndefined();
    expect(ds.session.failedTurnRecovery).toBeUndefined();
    expect(ds.hasHistory).toBe(true);
    expect(fallThrough).not.toHaveBeenCalled();
    expect(reply.mock.calls.at(-1)![0]).toMatch(/^<at id=ou_owner><\/at> /);
  });

  it('restores the previous CLI when cleanup throws after the old worker is retired', async () => {
    destroyPaneMock.mockImplementationOnce(() => { throw new Error('tmux unavailable'); });
    const ds = makeDs();
    activeDs = ds;
    const { reply, fallThrough, args } = trigger(ds);
    startQuotaFallbackChainSwitch(ds, args);
    await settle();

    expect(forkWorkerMock).not.toHaveBeenCalled();
    expect(ds.session.quotaFallback).toBeUndefined();
    expect(ds.session.cliSessionId).toBe('claude-native-1');
    expect(fallThrough).not.toHaveBeenCalled();
    expect(reply.mock.calls.at(-1)![0]).toMatch(/^<at id=ou_owner><\/at> /);
  });

  it('restores the interrupted turn when worker retirement fails before the old CLI is killed', async () => {
    killWorkerMock.mockImplementationOnce(() => { throw new Error('stream card persist failed'); });
    const ds = makeDs();
    ds.lastScreenStatus = 'limited';
    ds.usageLimit = { limited: true, kind: 'rate', retryAtMs: Date.now() + 60_000, retryLabel: '5 min', retryReady: false };
    activeDs = ds;
    const { reply, fallThrough, args } = trigger(ds);
    expect(startQuotaFallbackChainSwitch(ds, args)).toBe(true);
    await settle();

    expect(forkWorkerMock).not.toHaveBeenCalled();
    expect(ds.worker).toBe(args.worker);
    expect(ds.lastCliInputTurnId).toBe(TURN);
    expect(ds.activeInteractiveTurn.turnId).toBe(TURN);
    expect(ds.session.failedTurnRecovery).toBeUndefined();
    expect(Object.keys(ds.session.replyTargets)).toEqual([TURN]);
    expect(ds.session.quotaFallback).toBeUndefined();
    expect(fallThrough).toHaveBeenCalledTimes(1);
    expect(reply).not.toHaveBeenCalled();
  });

  it('hands a terminal-only quota episode back when retirement fails before close', async () => {
    killWorkerMock.mockImplementationOnce(() => { throw new Error('pre-close failure'); });
    const ds = makeDs();
    activeDs = ds;
    const { reply, fallThrough, args } = trigger(ds, 'usage');
    expect(startQuotaFallbackChainSwitch(ds, args)).toBe(true);
    await settle();

    expect(ds.worker).toBe(args.worker);
    expect(ds.worker.killed).toBe(false);
    expect(forkWorkerMock).not.toHaveBeenCalled();
    expect(ds.activeInteractiveTurn.turnId).toBe(TURN);
    expect(fallThrough).toHaveBeenCalledTimes(1);
    expect(reply).not.toHaveBeenCalled();
  });

  it('does not overwrite a replacement generation installed while the old worker exits', async () => {
    let finishExit!: (value: boolean) => void;
    waitExitMock.mockImplementationOnce(() => new Promise(resolve => { finishExit = resolve; }));
    const ds = makeDs();
    activeDs = ds;
    const { reply, fallThrough, args } = trigger(ds);
    expect(startQuotaFallbackChainSwitch(ds, args)).toBe(true);
    await settle();
    expect(killWorkerMock).toHaveBeenCalledTimes(1);

    const replacement = fakeWorker();
    const recoveredTurn = 'bmx-recovery-newer';
    ds.worker = replacement;
    ds.workerGeneration = 2;
    ds.session.workerGeneration = 2;
    ds.lastCliInputTurnId = recoveredTurn;
    ds.activeInteractiveTurn = { turnId: recoveredTurn, caller: ds.activeInteractiveTurn.caller, userPrompt: ds.lastUserPrompt };
    ds.session.failedTurnRecovery = { originalTurnId: TURN, turnId: recoveredTurn, caller: ds.activeInteractiveTurn.caller };
    finishExit(true);
    await settle();

    expect(forkWorkerMock).not.toHaveBeenCalled();
    expect(destroyPaneMock).not.toHaveBeenCalled();
    expect(ds.worker).toBe(replacement);
    expect(ds.lastCliInputTurnId).toBe(recoveredTurn);
    expect(ds.activeInteractiveTurn.turnId).toBe(recoveredTurn);
    expect(ds.session.quotaFallback).toBeUndefined();
    expect(reply).not.toHaveBeenCalled();
    expect(fallThrough).not.toHaveBeenCalled();
  });

  it('stops quietly when the session is closed while the old worker exits', async () => {
    const ds = makeDs();
    activeDs = ds;
    killWorkerMock.mockImplementationOnce(() => { activeDs = undefined; });
    const { reply, fallThrough, args } = trigger(ds);
    expect(startQuotaFallbackChainSwitch(ds, args)).toBe(true);
    await settle();

    expect(forkWorkerMock).not.toHaveBeenCalled();
    expect(ds.session.quotaFallback).toBeUndefined();
    expect(reply).not.toHaveBeenCalled();
    expect(fallThrough).not.toHaveBeenCalled();
  });

  it('owns repeated limit edges while one switch is in flight', async () => {
    const ds = makeDs();
    activeDs = ds;
    expect(startQuotaFallbackChainSwitch(ds, trigger(ds).args)).toBe(true);
    expect(startQuotaFallbackChainSwitch(ds, trigger(ds, 'usage').args)).toBe(true);
    await settle();
    expect(forkWorkerMock).toHaveBeenCalledTimes(1);
  });

  describe('transient rate limits', () => {
    afterEach(() => vi.useRealTimers());

    function limitedOn(ds: any, turnId: string): void {
      ds.lastCliInputTurnId = turnId;
      ds.session.lastFailedTurn = { turnId, failedAt: '2026-11-24T00:00:00.000Z', limitedSnapshot: true };
    }

    it('retries the same CLI five times with growing delays before switching', async () => {
      vi.useFakeTimers();
      const ds = makeDs();
      activeDs = ds;
      limitedOn(ds, TURN);
      const first = trigger(ds, 'rate', true);
      expect(startQuotaFallbackChainSwitch(ds, first.args)).toBe(true);
      expect(first.reply.mock.calls[0]![0]).toContain('最多 5 次');

      const delays: number[] = [];
      for (let attempt = 1; attempt <= QUOTA_FALLBACK_SAME_CLI_RETRIES; attempt++) {
        const before = recoverMock.mock.calls.length;
        let waited = 0;
        while (recoverMock.mock.calls.length === before) { await vi.advanceTimersByTimeAsync(1_000); waited += 1_000; }
        delays.push(waited);
        expect(recoverMock.mock.calls.at(-1)![1]).toMatchObject({ turnId: ds.session.lastFailedTurn.turnId, mode: 'retry' });
        // The retried turn hits the limit again as a recovery of the original turn.
        const retryTurn = `bmx-recovery-${attempt}`;
        ds.session.failedTurnRecovery = { originalTurnId: TURN, turnId: retryTurn, caller: ds.activeInteractiveTurn.caller };
        ds.activeInteractiveTurn = { ...ds.activeInteractiveTurn, turnId: retryTurn };
        limitedOn(ds, retryTurn);
        expect(startQuotaFallbackChainSwitch(ds, { ...first.args, sourceTurnId: retryTurn })).toBe(true);
      }
      expect(delays).toEqual([30_000, 60_000, 120_000, 240_000, 480_000]);
      // A stated reset shorter than this whole retry run must stay transient.
      expect(STATED_RESET_EXHAUSTED_MIN_WAIT_MS).toBeGreaterThanOrEqual(delays.reduce((sum, d) => sum + d, 0));
      expect(killWorkerMock).toHaveBeenCalledTimes(0);
      await vi.advanceTimersByTimeAsync(0);
      await vi.runOnlyPendingTimersAsync();
      expect(forkWorkerMock).toHaveBeenCalledTimes(1);
      expect(ds.session.quotaFallback).toEqual({ step: 1, cliId: 'traex', model: 'GPT-6.1-Sol' });
      expect(ds.session.failedTurnRecovery.originalTurnId).toBe(TURN);
      expect(first.reply.mock.calls.filter(call => String(call[0]).includes('最多 5 次'))).toHaveLength(1);
    });

    it('switches at once when the limit states a reset time', () => {
      const ds = makeDs();
      activeDs = ds;
      expect(startQuotaFallbackChainSwitch(ds, trigger(ds, 'rate', false).args)).toBe(true);
      expect(recoverMock).not.toHaveBeenCalled();
      expect(ds.quotaFallbackChainSwitching).toBe(true);
    });

    it('does not count another limited frame while a retry is still waiting', async () => {
      vi.useFakeTimers();
      const ds = makeDs();
      activeDs = ds;
      limitedOn(ds, TURN);
      const { args } = trigger(ds, 'rate', true);
      startQuotaFallbackChainSwitch(ds, args);
      expect(startQuotaFallbackChainSwitch(ds, args)).toBe(true);
      expect(ds.quotaFallbackChainRetries.attempts).toBe(1);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(recoverMock).toHaveBeenCalledTimes(1);
      expect(ds.quotaFallbackChainRetries.timer).toBeUndefined();
    });

    it('keeps ownership while the recovery Promise is in flight', async () => {
      vi.useFakeTimers();
      let finish!: (result: any) => void;
      recoverMock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      const ds = makeDs();
      activeDs = ds;
      limitedOn(ds, TURN);
      const first = trigger(ds, 'rate', true);
      startQuotaFallbackChainSwitch(ds, first.args);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(recoverMock).toHaveBeenCalledTimes(1);

      const duplicate = trigger(ds, 'rate', true);
      expect(startQuotaFallbackChainSwitch(ds, duplicate.args)).toBe(true);
      finish({ ok: true, state: 'accepted', turnId: 'bmx-recovery-accepted' });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(recoverMock).toHaveBeenCalledTimes(1);
      expect(first.fallThrough).not.toHaveBeenCalled();
      expect(duplicate.fallThrough).not.toHaveBeenCalled();
    });

    it('settles the latest guarded episode when an in-flight recovery refuses', async () => {
      vi.useFakeTimers();
      let finish!: (result: any) => void;
      recoverMock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      const ds = makeDs();
      activeDs = ds;
      limitedOn(ds, TURN);
      const first = trigger(ds, 'rate', true);
      startQuotaFallbackChainSwitch(ds, first.args);
      await vi.advanceTimersByTimeAsync(30_000);

      const latest = trigger(ds, 'rate', true);
      expect(startQuotaFallbackChainSwitch(ds, latest.args)).toBe(true);
      finish({ ok: false, error: 'session_not_active' });
      await vi.advanceTimersByTimeAsync(0);
      expect(recoverMock).toHaveBeenCalledTimes(1);
      expect(first.fallThrough).not.toHaveBeenCalled();
      expect(latest.fallThrough).toHaveBeenCalledTimes(1);
    });

    it('replaces the old timer when the same logical turn is manually recovered', async () => {
      vi.useFakeTimers();
      const ds = makeDs();
      activeDs = ds;
      limitedOn(ds, TURN);
      const first = trigger(ds, 'rate', true);
      startQuotaFallbackChainSwitch(ds, first.args);

      const manualTurn = 'bmx-recovery-manual';
      ds.session.failedTurnRecovery = { originalTurnId: TURN, turnId: manualTurn, caller: ds.activeInteractiveTurn.caller };
      ds.activeInteractiveTurn = { ...ds.activeInteractiveTurn, turnId: manualTurn };
      limitedOn(ds, manualTurn);
      const second = trigger(ds, 'rate', true);
      expect(startQuotaFallbackChainSwitch(ds, { ...second.args, sourceTurnId: manualTurn })).toBe(true);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(first.fallThrough).not.toHaveBeenCalled();
      expect(second.fallThrough).not.toHaveBeenCalled();
      expect(recoverMock).toHaveBeenCalledTimes(1);
      expect(recoverMock.mock.calls[0]![1]).toMatchObject({ turnId: manualTurn, mode: 'retry' });
    });

    it.each([
      ['refused', { ok: false, error: 'session_not_active' }],
      ['admitted with an unknown outcome', { ok: true, state: 'dispatch_unknown', turnId: 'bmx-recovery-x' }],
    ])('hands the limit back when a retry is %s', async (_name, result) => {
      vi.useFakeTimers();
      recoverMock.mockImplementationOnce(async () => result);
      const ds = makeDs();
      activeDs = ds;
      limitedOn(ds, TURN);
      const { fallThrough, args } = trigger(ds, 'rate', true);
      startQuotaFallbackChainSwitch(ds, args);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(recoverMock).toHaveBeenCalledTimes(1);
      expect(fallThrough).toHaveBeenCalledTimes(1);
      expect(forkWorkerMock).not.toHaveBeenCalled();
    });
  });

  describe('switch notice destination', () => {
    function registerWithNotice(notice: string | undefined): void {
      registerBot({
        larkAppId: APP,
        larkAppSecret: 'secret',
        cliId: 'claude-code',
        model: 'claude-opus-5-5',
        allowedUsers: ['ou_owner'],
        quotaFallbackChain: {
          enabled: true,
          kinds: ['usage', 'rate'],
          steps: [{ cliId: 'traex', model: 'GPT-6.1-Sol' }],
          ...(notice ? { notice } : {}),
        },
      } as any);
    }

    function withOwnerDm(ds: any, kind: 'usage' | 'rate' = 'rate', transient = false) {
      const base = trigger(ds, kind, transient);
      const notifyOwner = vi.fn(async (_text: string) => 'om_dm');
      return { ...base, notifyOwner, args: { ...base.args, notifyOwner } };
    }

    afterEach(() => vi.useRealTimers());

    it('posts the switch notice in the topic by default', async () => {
      registerWithNotice(undefined);
      const ds = makeDs();
      activeDs = ds;
      const { reply, notifyOwner, args } = withOwnerDm(ds);
      expect(startQuotaFallbackChainSwitch(ds, args)).toBe(true);
      await settle();
      expect(forkWorkerMock).toHaveBeenCalledTimes(1);
      expect(reply).toHaveBeenCalledTimes(1);
      expect(reply.mock.calls[0]![0]).toContain('TRAE · GPT-6.1-Sol');
      expect(notifyOwner).not.toHaveBeenCalled();
    });

    it('sends the switch notice only to the owner by DM with owner-dm', async () => {
      registerWithNotice('owner-dm');
      const ds = makeDs({}, { title: '登录页报错' });
      activeDs = ds;
      const { reply, notifyOwner, args } = withOwnerDm(ds);
      expect(startQuotaFallbackChainSwitch(ds, args)).toBe(true);
      await settle();
      expect(forkWorkerMock).toHaveBeenCalledTimes(1);
      expect(ds.session.quotaFallback).toEqual({ step: 1, cliId: 'traex', model: 'GPT-6.1-Sol' });
      expect(reply).not.toHaveBeenCalled();
      expect(notifyOwner).toHaveBeenCalledTimes(1);
      expect(notifyOwner.mock.calls[0]![0]).toContain('TRAE · GPT-6.1-Sol');
      expect(notifyOwner.mock.calls[0]![0]).toContain('登录页报错');
    });

    it('sends the same-CLI retry notice only to the owner with owner-dm', () => {
      vi.useFakeTimers();
      registerWithNotice('owner-dm');
      const ds = makeDs();
      activeDs = ds;
      ds.session.lastFailedTurn = { turnId: TURN, failedAt: '2026-11-24T00:00:00.000Z', limitedSnapshot: true };
      const { reply, notifyOwner, args } = withOwnerDm(ds, 'rate', true);
      expect(startQuotaFallbackChainSwitch(ds, args)).toBe(true);
      expect(reply).not.toHaveBeenCalled();
      expect(notifyOwner).toHaveBeenCalledTimes(1);
      // Anchor on the stable destination label carried by the retry notice,
      // not on localized wording or the retry-count phrase.
      expect(String(notifyOwner.mock.calls[0]![0])).toContain('TRAE · GPT-6.1-Sol');
    });

    it('switches without any message with off', async () => {
      registerWithNotice('off');
      const ds = makeDs();
      activeDs = ds;
      const { reply, notifyOwner, args } = withOwnerDm(ds);
      expect(startQuotaFallbackChainSwitch(ds, args)).toBe(true);
      await settle();
      expect(forkWorkerMock).toHaveBeenCalledTimes(1);
      expect(ds.session.quotaFallback).toEqual({ step: 1, cliId: 'traex', model: 'GPT-6.1-Sol' });
      expect(reply).not.toHaveBeenCalled();
      expect(notifyOwner).not.toHaveBeenCalled();
    });

    it('names the session by its id in the owner DM when it has no title', async () => {
      registerWithNotice('owner-dm');
      const ds = makeDs();
      activeDs = ds;
      const { reply, notifyOwner, args } = withOwnerDm(ds);
      expect(startQuotaFallbackChainSwitch(ds, args)).toBe(true);
      await settle();
      expect(reply).not.toHaveBeenCalled();
      const dm = String(notifyOwner.mock.calls[0]![0]);
      const [contextLine, ...noticeLines] = dm.split('\n');
      // The context line carries the session-id fallback (first 8 chars); the
      // notice body follows on its own line with the stable destination label.
      expect(contextLine).toContain('sess-cha');
      expect(noticeLines.join('\n')).toContain('TRAE · GPT-6.1-Sol');
    });

    it('keeps notices in the topic when the session is the owner\'s own 1:1 chat', async () => {
      registerWithNotice('owner-dm');
      // Production stamps creatorOpenId with the inbound p2p sender (the peer).
      const ds = makeDs({ chatType: 'p2p' }, { chatType: 'p2p', ownerOpenId: 'ou_owner', creatorOpenId: 'ou_owner' });
      activeDs = ds;
      const { reply, notifyOwner, args } = withOwnerDm(ds);
      expect(startQuotaFallbackChainSwitch(ds, args)).toBe(true);
      await settle();
      expect(notifyOwner).not.toHaveBeenCalled();
      expect(reply).toHaveBeenCalledTimes(1);
      expect(reply.mock.calls[0]![0]).toContain('TRAE · GPT-6.1-Sol');
    });

    it('does not reuse a scheduled session in another user\'s p2p chat for owner-dm (switch)', async () => {
      // Owner A (ou_owner) created a scheduled task targeting user B's p2p
      // (chat oc_B_p2p). The schedule path binds the fresh session to B's chat
      // but stamps A as session.ownerOpenId and runs the turn as
      // schedule_creator A; creatorOpenId stays unset for schedule-created
      // sessions. The notice must DM A instead of leaking into B's chat.
      registerWithNotice('owner-dm');
      const scheduledCaller = {
        requestUserOpenId: 'ou_owner', requestLarkAppId: APP, senderType: 'user' as const,
        source: 'schedule_creator' as const, taskId: 'sch_1',
      };
      const ds = makeDs(
        { chatId: 'oc_B_p2p', chatType: 'p2p', activeInteractiveTurn: { turnId: TURN, caller: scheduledCaller, userPrompt: '把登录页的报错修掉' } },
        { chatId: 'oc_B_p2p', chatType: 'p2p', ownerOpenId: 'ou_owner' },
      );
      activeDs = ds;
      const { reply, notifyOwner, args } = withOwnerDm(ds);
      expect(startQuotaFallbackChainSwitch(ds, args)).toBe(true);
      await settle();
      expect(forkWorkerMock).toHaveBeenCalledTimes(1);
      expect(reply).not.toHaveBeenCalled();
      expect(notifyOwner).toHaveBeenCalledTimes(1);
      expect(String(notifyOwner.mock.calls[0]![0])).toContain('TRAE · GPT-6.1-Sol');
    });

    it('does not reuse a scheduled session in another user\'s p2p chat for owner-dm (retry)', () => {
      vi.useFakeTimers();
      registerWithNotice('owner-dm');
      const scheduledCaller = {
        requestUserOpenId: 'ou_owner', requestLarkAppId: APP, senderType: 'user' as const,
        source: 'schedule_creator' as const, taskId: 'sch_1',
      };
      const ds = makeDs(
        { chatId: 'oc_B_p2p', chatType: 'p2p', activeInteractiveTurn: { turnId: TURN, caller: scheduledCaller, userPrompt: '把登录页的报错修掉' } },
        { chatId: 'oc_B_p2p', chatType: 'p2p', ownerOpenId: 'ou_owner' },
      );
      activeDs = ds;
      ds.session.lastFailedTurn = { turnId: TURN, failedAt: '2026-11-24T00:00:00.000Z', limitedSnapshot: true };
      const { reply, notifyOwner, args } = withOwnerDm(ds, 'rate', true);
      expect(startQuotaFallbackChainSwitch(ds, args)).toBe(true);
      expect(reply).not.toHaveBeenCalled();
      expect(notifyOwner).toHaveBeenCalledTimes(1);
    });

    it('stays silent with off in the owner\'s own 1:1 chat after a successful switch', async () => {
      registerWithNotice('off');
      const ds = makeDs({ chatType: 'p2p' }, { chatType: 'p2p', ownerOpenId: 'ou_owner' });
      activeDs = ds;
      const { reply, notifyOwner, args } = withOwnerDm(ds);
      expect(startQuotaFallbackChainSwitch(ds, args)).toBe(true);
      await settle();
      expect(forkWorkerMock).toHaveBeenCalledTimes(1);
      expect(ds.session.quotaFallback).toEqual({ step: 1, cliId: 'traex', model: 'GPT-6.1-Sol' });
      expect(reply).not.toHaveBeenCalled();
      expect(notifyOwner).not.toHaveBeenCalled();
    });

    it('stays silent with off in the owner\'s own 1:1 chat for the same-CLI retry notice', () => {
      vi.useFakeTimers();
      registerWithNotice('off');
      const ds = makeDs({ chatType: 'p2p' }, { chatType: 'p2p', ownerOpenId: 'ou_owner' });
      activeDs = ds;
      ds.session.lastFailedTurn = { turnId: TURN, failedAt: '2026-11-24T00:00:00.000Z', limitedSnapshot: true };
      const { reply, notifyOwner, args } = withOwnerDm(ds, 'rate', true);
      expect(startQuotaFallbackChainSwitch(ds, args)).toBe(true);
      expect(reply).not.toHaveBeenCalled();
      expect(notifyOwner).not.toHaveBeenCalled();
    });

    it('still DMs the owner from another person\'s 1:1 chat', async () => {
      registerWithNotice('owner-dm');
      const ds = makeDs({ chatType: 'p2p' }, { chatType: 'p2p', ownerOpenId: HUMAN });
      activeDs = ds;
      const { reply, notifyOwner, args } = withOwnerDm(ds);
      expect(startQuotaFallbackChainSwitch(ds, args)).toBe(true);
      await settle();
      expect(reply).not.toHaveBeenCalled();
      expect(notifyOwner).toHaveBeenCalledTimes(1);
    });

    it('keeps the topic quiet with owner-dm when no owner channel is wired', async () => {
      registerWithNotice('owner-dm');
      const ds = makeDs();
      activeDs = ds;
      const { reply, args } = trigger(ds);
      expect(startQuotaFallbackChainSwitch(ds, args)).toBe(true);
      await settle();
      expect(forkWorkerMock).toHaveBeenCalledTimes(1);
      expect(reply).not.toHaveBeenCalled();
    });

    it.each(['owner-dm', 'off'])('still asks in the topic for a resend when the switch fails (%s)', async notice => {
      registerWithNotice(notice);
      forkWorkerMock.mockImplementation(() => false);
      const ds = makeDs();
      activeDs = ds;
      const { reply, notifyOwner, args } = withOwnerDm(ds);
      expect(startQuotaFallbackChainSwitch(ds, args)).toBe(true);
      await settle();
      expect(reply).toHaveBeenCalledTimes(1);
      expect(reply.mock.calls[0]![0]).toMatch(/^<at id=ou_owner><\/at> /);
      expect(notifyOwner).not.toHaveBeenCalled();
    });
  });

  describe('API safety refusal', () => {
    const CONT = `${QUOTA_FALLBACK_TURN_PREFIX}continuation`;

    function registerRefusalChain(kinds: string[] = ['usage', 'rate', 'refusal'], steps?: any[], notice?: string): void {
      registerBot({
        larkAppId: APP,
        larkAppSecret: 'secret',
        cliId: 'claude-code',
        model: 'claude-opus-5-5',
        allowedUsers: ['ou_owner'],
        env: { ANTHROPIC_BASE_URL: 'https://relay.example' },
        quotaFallbackChain: {
          enabled: true,
          kinds,
          steps: steps ?? [{ cliId: 'claude-code', model: 'gateway-model-a' }, { cliId: 'claude-code', model: 'gateway-model-b' }],
          ...(notice ? { notice } : {}),
        },
      } as any);
    }

    function refusal(ds: any, sourceTurnId = TURN) {
      const reply = vi.fn(async (_text: string) => 'om_notice');
      return { reply, args: { kind: 'refusal' as const, sourceTurnId, worker: ds.worker, reply } };
    }

    /** The session after a refusal switch: on gateway-model-a, running its continuation. */
    function continuationDs(refusalTurnId: string | undefined): any {
      const ds = makeDs({
        lastCliInputTurnId: CONT,
        activeInteractiveTurn: {
          turnId: CONT,
          caller: { requestUserOpenId: HUMAN, requestLarkAppId: APP, senderType: 'user', source: 'failed_turn_recovery' },
          userPrompt: '把登录页的报错修掉',
        },
      }, {
        model: 'claude-opus-5-5',
        quotaFallback: { step: 1, cliId: 'claude-code', model: 'gateway-model-a', ...(refusalTurnId ? { refusalTurnId } : {}) },
        failedTurnRecovery: { originalTurnId: TURN, turnId: CONT, caller: { requestUserOpenId: HUMAN, requestLarkAppId: APP, senderType: 'user' } },
      });
      ds.session.replyTargets[CONT] = { ...ds.session.replyTargets[TURN] };
      return ds;
    }

    it('resumes the native conversation on the next model of the same CLI and says why', async () => {
      registerRefusalChain();
      const ds = makeDs();
      activeDs = ds;
      const { reply, args } = refusal(ds);
      expect(startQuotaFallbackChainSwitch(ds, args)).toBe(true);
      await settle();

      const [, input, opts] = forkWorkerMock.mock.calls[0]!;
      expect(opts.resume).toBe(true);
      expect(input.content).toMatch(/^<follow-up>/);
      expect(input.content).toContain('安全拦截');
      expect(ds.session.quotaFallback).toEqual({ step: 1, cliId: 'claude-code', model: 'gateway-model-a', refusalTurnId: TURN });
      expect(ds.session.cliSessionId).toBe('claude-native-1');
      expect(ds.session.failedTurnRecovery).toMatchObject({ originalTurnId: TURN, turnId: opts.turnId });
      expect(reply).toHaveBeenCalledTimes(1);
      expect(reply.mock.calls[0]![0]).toContain('安全拦截');
      expect(reply.mock.calls[0]![0]).toContain('Claude · claude-opus-5-5');
      expect(reply.mock.calls[0]![0]).toContain('Claude · gateway-model-a');
    });

    it.each([
      ['refusal is not listed (the default kinds)', () => registerRefusalChain(['usage', 'rate'])],
      ['the next step is another CLI', () => registerRefusalChain(['usage', 'rate', 'refusal'], [{ cliId: 'traex', model: 'GPT-6.1-Sol' }])],
    ])('keeps the refusal with the user when %s', (_name, configure) => {
      configure();
      const ds = makeDs();
      activeDs = ds;
      expect(startQuotaFallbackChainSwitch(ds, refusal(ds).args)).toBe(false);
      expect(killWorkerMock).not.toHaveBeenCalled();
      expect(ds.session.quotaFallback).toBeUndefined();
    });

    it('does not switch again when the new model refuses the same turn', async () => {
      registerRefusalChain();
      // Control: without the mark the same continuation would move on.
      const unmarked = continuationDs(undefined);
      activeDs = unmarked;
      expect(startQuotaFallbackChainSwitch(unmarked, refusal(unmarked, CONT).args)).toBe(true);
      await settle();
      expect(unmarked.session.quotaFallback).toMatchObject({ step: 2, model: 'gateway-model-b' });

      vi.clearAllMocks();
      const ds = continuationDs(TURN);
      activeDs = ds;
      expect(startQuotaFallbackChainSwitch(ds, refusal(ds, CONT).args)).toBe(false);
      expect(killWorkerMock).not.toHaveBeenCalled();
      expect(ds.session.quotaFallback).toEqual({ step: 1, cliId: 'claude-code', model: 'gateway-model-a', refusalTurnId: TURN });
    });

    it('keeps the once-per-turn mark through a quota switch of the same turn', async () => {
      registerRefusalChain(['usage', 'rate', 'refusal'], [
        { cliId: 'claude-code', model: 'gateway-model-a' },
        { cliId: 'claude-code', model: 'gateway-model-b' },
        { cliId: 'claude-code', model: 'gateway-model-c' },
      ]);
      const ds = continuationDs(TURN);
      activeDs = ds;
      const { args } = trigger(ds, 'usage');
      expect(startQuotaFallbackChainSwitch(ds, { ...args, sourceTurnId: CONT })).toBe(true);
      await settle();
      expect(ds.session.quotaFallback).toEqual({ step: 2, cliId: 'claude-code', model: 'gateway-model-b', refusalTurnId: TURN });
    });

    it('a later user turn may switch for a refusal again', async () => {
      registerRefusalChain();
      const ds = makeDs({}, { quotaFallback: { step: 1, cliId: 'claude-code', model: 'gateway-model-a', refusalTurnId: 'om_earlier' } });
      activeDs = ds;
      expect(startQuotaFallbackChainSwitch(ds, refusal(ds).args)).toBe(true);
      await settle();
      expect(ds.session.quotaFallback).toEqual({ step: 2, cliId: 'claude-code', model: 'gateway-model-b', refusalTurnId: TURN });
    });

    it('settles the held turn as switched before retiring the old CLI', async () => {
      registerRefusalChain();
      const ds = makeDs();
      activeDs = ds;
      const order: string[] = [];
      killWorkerMock.mockImplementationOnce(() => order.push('kill'));
      const settleRefusedTurn = vi.fn(async (resolution: string) => { order.push(`settle:${resolution}`); });
      expect(startQuotaFallbackChainSwitch(ds, { ...refusal(ds).args, settleRefusedTurn })).toBe(true);
      await settle();
      expect(order).toEqual(['settle:switched', 'kill']);
      expect(settleRefusedTurn).toHaveBeenCalledTimes(1);
      expect(forkWorkerMock).toHaveBeenCalledTimes(1);
    });

    it('hands the held turn back as failed when the switch declines before retiring anything', async () => {
      registerRefusalChain();
      prepareMock.mockImplementation(async () => { throw new Error('identity_material_unavailable'); });
      const ds = makeDs();
      activeDs = ds;
      const settleRefusedTurn = vi.fn(async (_resolution: string) => {});
      const { reply, args } = refusal(ds);
      expect(startQuotaFallbackChainSwitch(ds, { ...args, settleRefusedTurn })).toBe(true);
      await settle();
      expect(settleRefusedTurn.mock.calls).toEqual([['failed']]);
      expect(killWorkerMock).not.toHaveBeenCalled();
      expect(reply).not.toHaveBeenCalled();
    });

    it('says in the topic that a refused turn was overtaken by a newer message, without @', async () => {
      registerRefusalChain();
      let finishExit!: (value: boolean) => void;
      waitExitMock.mockImplementationOnce(() => new Promise(resolve => { finishExit = resolve; }));
      const ds = makeDs();
      activeDs = ds;
      const settleRefusedTurn = vi.fn(async (_resolution: string) => {});
      const { reply, args } = refusal(ds);
      expect(startQuotaFallbackChainSwitch(ds, { ...args, settleRefusedTurn })).toBe(true);
      await settle();
      ds.worker = fakeWorker();
      ds.lastCliInputTurnId = 'om_newer';
      finishExit(true);
      await settle();
      expect(settleRefusedTurn.mock.calls).toEqual([['switched']]);
      expect(forkWorkerMock).not.toHaveBeenCalled();
      expect(reply).toHaveBeenCalledTimes(1);
      expect(reply.mock.calls[0]![0]).toContain('新消息');
      expect(reply.mock.calls[0]![0]).not.toContain('<at ');
    });

    it.each([
      ['the bot did not opt in', ['usage', 'rate']],
      ['the bot opted in', ['usage', 'rate', 'refusal']],
    ])('never lets a refusal ride on an in-flight switch when %s', async (_name, kinds) => {
      registerRefusalChain(kinds);
      const ds = makeDs();
      activeDs = ds;
      const quota = trigger(ds, 'usage');
      expect(startQuotaFallbackChainSwitch(ds, quota.args)).toBe(true);
      expect(ds.quotaFallbackChainSwitching).toBe(true);
      expect(startQuotaFallbackChainSwitch(ds, refusal(ds).args)).toBe(false);
      expect(ds.quotaFallbackChainSwitchFallThrough).toBe(quota.fallThrough);
      await settle();
    });

    it('follows notice=off for the refusal switch notice, like a quota switch', async () => {
      registerRefusalChain(undefined, undefined, 'off');
      const ds = makeDs();
      activeDs = ds;
      const notifyOwner = vi.fn(async (_text: string) => 'om_dm');
      const { reply, args } = refusal(ds);
      expect(startQuotaFallbackChainSwitch(ds, { ...args, notifyOwner })).toBe(true);
      await settle();
      expect(forkWorkerMock).toHaveBeenCalledTimes(1);
      expect(ds.session.quotaFallback).toMatchObject({ model: 'gateway-model-a', refusalTurnId: TURN });
      expect(reply).not.toHaveBeenCalled();
      expect(notifyOwner).not.toHaveBeenCalled();
    });

    it('sends the refusal switch notice to the owner only with notice=owner-dm', async () => {
      registerRefusalChain(undefined, undefined, 'owner-dm');
      const ds = makeDs();
      activeDs = ds;
      const notifyOwner = vi.fn(async (_text: string) => 'om_dm');
      const { reply, args } = refusal(ds);
      expect(startQuotaFallbackChainSwitch(ds, { ...args, notifyOwner })).toBe(true);
      await settle();
      expect(reply).not.toHaveBeenCalled();
      expect(notifyOwner).toHaveBeenCalledTimes(1);
      expect(String(notifyOwner.mock.calls[0]![0])).toContain('安全拦截');
    });

    it.each(['owner-dm', 'off'])('still asks in the topic when a newer message overtook the refused turn (%s)', async notice => {
      registerRefusalChain(undefined, undefined, notice);
      let finishExit!: (value: boolean) => void;
      waitExitMock.mockImplementationOnce(() => new Promise(resolve => { finishExit = resolve; }));
      const ds = makeDs();
      activeDs = ds;
      const notifyOwner = vi.fn(async (_text: string) => 'om_dm');
      const { reply, args } = refusal(ds);
      expect(startQuotaFallbackChainSwitch(ds, { ...args, notifyOwner, settleRefusedTurn: async () => {} })).toBe(true);
      await settle();
      ds.worker = fakeWorker();
      ds.lastCliInputTurnId = 'om_newer';
      finishExit(true);
      await settle();
      expect(reply).toHaveBeenCalledTimes(1);
      expect(reply.mock.calls[0]![0]).toContain('新消息');
      expect(notifyOwner).not.toHaveBeenCalled();
    });

    it('reports a resume that cannot start to the owner, worded for the refusal', async () => {
      registerRefusalChain();
      forkWorkerMock.mockImplementation(() => false);
      const ds = makeDs();
      activeDs = ds;
      const { reply, args } = refusal(ds);
      expect(startQuotaFallbackChainSwitch(ds, args)).toBe(true);
      await settle();
      expect(ds.session.quotaFallback).toBeUndefined();
      expect(reply.mock.calls.at(-1)![0]).toMatch(/^<at id=ou_owner><\/at> .*安全拦截/);
    });
  });

  describe('stop cancellation before commit', () => {
    function registerAllKinds(): void {
      registerBot({
        larkAppId: APP,
        larkAppSecret: 'secret',
        cliId: 'claude-code',
        model: 'claude-opus-5-5',
        allowedUsers: ['ou_owner'],
        env: { ANTHROPIC_BASE_URL: 'https://relay.example' },
        quotaFallbackChain: {
          enabled: true,
          kinds: ['usage', 'rate', 'refusal'],
          steps: [
            { cliId: 'claude-code', model: 'gateway-model-a' },
            { cliId: 'claude-code', model: 'gateway-model-b' },
          ],
        },
      } as any);
    }

    it.each(['usage', 'rate', 'refusal'] as const)(
      'cancels %s switch while waiting for the mutation gate without retiring or forking',
      async kind => {
        registerAllKinds();
        const ds = makeDs();
        activeDs = ds;
        let releaseGate!: () => void;
        const holding = withBotTurnMutation(APP, () => new Promise<void>(resolve => { releaseGate = resolve; }));
        await new Promise(resolve => setTimeout(resolve, 0));

        const settleRefusedTurn = vi.fn(async (_resolution: 'switched' | 'failed') => {});
        const { reply, fallThrough, args } = trigger(ds, kind);
        expect(startQuotaFallbackChainSwitch(ds, {
          ...args,
          ...(kind === 'refusal' ? { settleRefusedTurn } : {}),
        })).toBe(true);
        expect(ds.quotaFallbackChainSwitching).toBe(true);

        expect(cancelQuotaFallbackChainSwitch(ds, { worker: ds.worker })).toBe(true);
        // Cancellation is idempotent and keeps the in-flight ownership latch until runSwitch settles.
        expect(cancelQuotaFallbackChainSwitch(ds, { worker: ds.worker })).toBe(false);
        expect(ds.quotaFallbackChainSwitching).toBe(true);

        releaseGate();
        await holding;
        await settle();

        expect(prepareMock).not.toHaveBeenCalled();
        expect(killWorkerMock).not.toHaveBeenCalled();
        expect(forkWorkerMock).not.toHaveBeenCalled();
        expect(reply).not.toHaveBeenCalled();
        expect(ds.session.quotaFallback).toBeUndefined();
        expect(ds.quotaFallbackChainSwitching).toBe(false);
        expect(ds.quotaFallbackChainSwitch).toBeUndefined();
        if (kind === 'refusal') {
          expect(settleRefusedTurn.mock.calls).toEqual([['failed']]);
          expect(fallThrough).not.toHaveBeenCalled();
        } else {
          expect(fallThrough).toHaveBeenCalledTimes(1);
        }
      },
    );

    it.each(['usage', 'refusal'] as const)(
      'cancels %s switch during identity preparation and restores routing state',
      async kind => {
        registerAllKinds();
        let finishPrepare!: () => void;
        prepareMock.mockImplementationOnce(() => new Promise<void>(resolve => { finishPrepare = resolve; }));

        const priorTarget = { rootMessageId: 'om_root', turnId: TURN, updatedAt: '2026-11-23T00:00:00.000Z' };
        const ds = makeDs({
          scope: 'chat',
          currentReplyTarget: priorTarget,
        }, {
          currentReplyTarget: { ...priorTarget },
          turnReplyContexts: { [TURN]: { rootMessageId: 'om_root' } },
        });
        const originalActive = ds.activeInteractiveTurn;
        const originalReplyTargets = ds.session.replyTargets;
        const originalTurnReplyContexts = ds.session.turnReplyContexts;
        activeDs = ds;

        const settleRefusedTurn = vi.fn(async (_resolution: 'switched' | 'failed') => {});
        const { reply, fallThrough, args } = trigger(ds, kind);
        expect(startQuotaFallbackChainSwitch(ds, {
          ...args,
          ...(kind === 'refusal' ? { settleRefusedTurn } : {}),
        })).toBe(true);

        await vi.waitFor(() => expect(prepareMock).toHaveBeenCalledTimes(1));
        expect(cancelQuotaFallbackChainSwitch(ds, { worker: ds.worker })).toBe(true);
        finishPrepare();
        await settle();

        expect(killWorkerMock).not.toHaveBeenCalled();
        expect(forkWorkerMock).not.toHaveBeenCalled();
        expect(reply).not.toHaveBeenCalled();
        expect(ds.activeInteractiveTurn).toBe(originalActive);
        expect(ds.currentReplyTarget).toBe(priorTarget);
        expect(ds.session.failedTurnRecovery).toBeUndefined();
        expect(ds.session.replyTargets).toBe(originalReplyTargets);
        expect(ds.session.turnReplyContexts).toBe(originalTurnReplyContexts);
        expect(ds.quotaFallbackChainSwitching).toBe(false);
        if (kind === 'refusal') {
          expect(settleRefusedTurn.mock.calls).toEqual([['failed']]);
        } else {
          expect(fallThrough).toHaveBeenCalledTimes(1);
        }
      },
    );

    it('keeps in-flight ownership after cancel so a duplicate limit cannot launch a second switch before settle', async () => {
      registerAllKinds();
      const ds = makeDs();
      activeDs = ds;
      let releaseGate!: () => void;
      const holding = withBotTurnMutation(APP, () => new Promise<void>(resolve => { releaseGate = resolve; }));
      await new Promise(resolve => setTimeout(resolve, 0));

      const first = trigger(ds, 'usage');
      expect(startQuotaFallbackChainSwitch(ds, first.args)).toBe(true);
      expect(cancelQuotaFallbackChainSwitch(ds, { worker: ds.worker })).toBe(true);

      // Duplicate quota edge before settle is absorbed and swaps the guarded fallThrough;
      // refusal still does not ride on the in-flight switch.
      const second = trigger(ds, 'rate');
      expect(startQuotaFallbackChainSwitch(ds, second.args)).toBe(true);
      expect(startQuotaFallbackChainSwitch(ds, trigger(ds, 'refusal').args)).toBe(false);

      releaseGate();
      await holding;
      await settle();

      expect(killWorkerMock).not.toHaveBeenCalled();
      expect(forkWorkerMock).not.toHaveBeenCalled();
      expect(first.fallThrough).not.toHaveBeenCalled();
      expect(second.fallThrough).toHaveBeenCalledTimes(1);
      expect(ds.quotaFallbackChainSwitching).toBe(false);
    });

    it('settles an overlapping quota fallThrough when a cancelled refusal switch declines before commit', async () => {
      registerAllKinds();
      const ds = makeDs();
      activeDs = ds;
      let releaseGate!: () => void;
      const holding = withBotTurnMutation(APP, () => new Promise<void>(resolve => { releaseGate = resolve; }));
      await new Promise(resolve => setTimeout(resolve, 0));

      const settleRefusedTurn = vi.fn(async (_resolution: 'switched' | 'failed') => {});
      const refTrigger = trigger(ds, 'refusal');
      expect(startQuotaFallbackChainSwitch(ds, { ...refTrigger.args, settleRefusedTurn })).toBe(true);
      expect(cancelQuotaFallbackChainSwitch(ds, { worker: ds.worker })).toBe(true);

      // An overlapping usage limit arrives while the refusal switch still owns the in-flight latch.
      const quotaTrigger = trigger(ds, 'usage');
      expect(startQuotaFallbackChainSwitch(ds, quotaTrigger.args)).toBe(true);

      releaseGate();
      await holding;
      await settle();

      expect(killWorkerMock).not.toHaveBeenCalled();
      expect(forkWorkerMock).not.toHaveBeenCalled();
      expect(settleRefusedTurn.mock.calls).toEqual([['failed']]);
      expect(quotaTrigger.fallThrough).toHaveBeenCalledTimes(1);
      expect(ds.quotaFallbackChainSwitching).toBe(false);
    });

    it('cannot be cancelled after the commit point (during refusal settle or worker exit)', async () => {
      registerAllKinds();
      let finishSettle!: () => void;
      const settleRefusedTurn = vi.fn(
        (_resolution: 'switched' | 'failed') => new Promise<void>(resolve => { finishSettle = resolve; }),
      );
      let finishExit!: (exited: boolean) => void;
      waitExitMock.mockImplementationOnce(() => new Promise(resolve => { finishExit = resolve; }));

      const ds = makeDs();
      const originalWorker = ds.worker;
      activeDs = ds;
      const { args } = trigger(ds, 'refusal');
      expect(startQuotaFallbackChainSwitch(ds, { ...args, settleRefusedTurn })).toBe(true);

      await vi.waitFor(() => expect(settleRefusedTurn).toHaveBeenCalledWith('switched'));
      // Past commit point: stop during settleRefusedTurn('switched') is ignored.
      expect(cancelQuotaFallbackChainSwitch(ds, { worker: originalWorker })).toBe(false);
      finishSettle();

      await vi.waitFor(() => expect(killWorkerMock).toHaveBeenCalledTimes(1));
      // Still past commit point during worker retirement wait.
      expect(cancelQuotaFallbackChainSwitch(ds, { worker: originalWorker })).toBe(false);
      finishExit(true);
      await settle();

      expect(settleRefusedTurn.mock.calls).toEqual([['switched']]);
      expect(forkWorkerMock).toHaveBeenCalledTimes(1);
      expect(ds.session.quotaFallback).toMatchObject({ step: 1, cliId: 'claude-code', model: 'gateway-model-a' });
      expect(ds.quotaFallbackChainSwitching).toBe(false);
    });

    it('scopes cancellation to the exact worker and turn and does not poison a later switch', async () => {
      registerAllKinds();
      const ds = makeDs();
      activeDs = ds;
      let releaseGate!: () => void;
      const holding = withBotTurnMutation(APP, () => new Promise<void>(resolve => { releaseGate = resolve; }));
      await new Promise(resolve => setTimeout(resolve, 0));

      const first = trigger(ds, 'usage');
      expect(startQuotaFallbackChainSwitch(ds, first.args)).toBe(true);

      // Wrong worker or wrong turnId must not cancel.
      expect(cancelQuotaFallbackChainSwitch(ds, { worker: fakeWorker() })).toBe(false);
      expect(cancelQuotaFallbackChainSwitch(ds, { worker: ds.worker, turnId: 'om_other_turn' })).toBe(false);
      expect(ds.quotaFallbackChainSwitch?.cancelled).toBe(false);

      // Exact turnId cancels the first switch cleanly.
      expect(cancelQuotaFallbackChainSwitch(ds, { worker: ds.worker, turnId: TURN })).toBe(true);
      releaseGate();
      await holding;
      await settle();
      expect(forkWorkerMock).not.toHaveBeenCalled();

      // A later switch on the next turn proceeds normally.
      const nextTurn = 'om_second_turn';
      ds.lastCliInputTurnId = nextTurn;
      ds.activeInteractiveTurn = {
        turnId: nextTurn,
        caller: { requestUserOpenId: HUMAN, requestLarkAppId: APP, senderType: 'user' },
        userPrompt: '继续处理第二个任务',
      };
      ds.session.replyTargets[nextTurn] = { ...ds.session.replyTargets[TURN] };
      const second = trigger(ds, 'usage');
      expect(startQuotaFallbackChainSwitch(ds, { ...second.args, sourceTurnId: nextTurn })).toBe(true);
      await settle();
      expect(forkWorkerMock).toHaveBeenCalledTimes(1);
      expect(ds.session.quotaFallback).toEqual({ step: 1, cliId: 'claude-code', model: 'gateway-model-a' });
    });
  });
});
