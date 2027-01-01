import * as registrationStore from '../src/services/idempotency-store.js';
/**
 * P2: daemon-side retry of `final_output` on transient Lark failures.
 *
 * The worker pops each turn off its queue at emit time and never re-sends
 * the same payload, so the daemon owns retry. We verify:
 *   - transient sessionReply rejections retry up to 3 times with backoff
 *   - dedup marker is committed only after a successful send
 *   - MessageWithdrawnError aborts retries (no point), commits dedup, and
 *     closes the session
 *   - 3 consecutive failures give up and DO NOT commit the dedup marker
 *     (so any retransmit can still deliver)
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { config } from '../src/config.js';
import { normalizeFeedbackPolicy } from '../src/services/feedback-policy.js';
import { dashboardEventBus } from '../src/core/dashboard-events.js';
import { bindGroupContextDelivery, readGroupContextDeliveryBinding, writePreparedGroupContext } from '../src/services/group-context-delivery-store.js';
import { groupContextEpoch } from '../src/services/group-context-prompt.js';
import MarkdownIt from 'markdown-it';
import * as cotMessage from '../src/im/lark/cot-message.js';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import { drainDoubaoTranscript } from '../src/services/doubao-transcript.js';
import { pathToFileURL } from 'node:url';
import { outputSnapshot } from '../src/services/universal-output-handoff.js';
import { OutputDeliveryJournal, outputDeliveryJournal } from '../src/services/output-delivery-journal.js';
import { OutputDeliveryCoordinator } from '../src/services/output-delivery-coordinator.js';
import { LocalAddressOutboundError, prepareLocalAddressContent, sanitizeLocalAddressText } from '../src/im/lark/local-address-policy.js';
import { localAddressContextForBot } from '../src/im/lark/local-address-context.js';
import { localHttpOrigin } from '../src/core/dashboard-url.js';
import { finalOutputSnapshot } from '../src/services/final-output-handoff.js';
import { FinalOutputHandoffStore } from '../src/services/final-output-handoff-store.js';
import { FinalOutputHandoffHost, FinalOutputRejectedError } from '../src/services/final-output-handoff-host.js';
import * as asyncTriggerStore from '../src/services/async-trigger-store.js';
import { resolveAsyncTriggerState } from '../src/services/async-trigger-state.js';
import { TurnSendLedger } from '../src/services/turn-send-ledger.js';
import { privateGuidance, recordLateGuidanceFailure, recordLateGuidanceFinal, type GuidanceIo } from '../src/services/private-guidance.js';
import { deferred } from './helpers/feedback-deferred.js';
import { productionFunction } from './helpers/codex-async-answer-function-harness.js';
import {
  decideFailureDispatcherMention,
  recordFailureDispatcherMention,
  FAILURE_DISPATCHER_MENTION_COOLDOWN_MS,
  type FailureDispatcherMentionInput,
} from '../src/core/failure-notice-dispatcher-mention.js';

const topicDetailMock = vi.fn(async () => ({ items: [{ message_id: 'om_root', deleted: true }] }));
const settleCodexAppBtwQuotaMock = vi.hoisted(() => vi.fn(async () => true));
vi.mock('../src/services/codex-app-btw-quota.js', () => ({ settleCodexAppBtwQuota: settleCodexAppBtwQuotaMock }));
const updateMessageMock = vi.fn(async () => {});
const substituteOwnerMocks = vi.hoisted(() => {
  class SubstituteOwnerSendError extends Error {
    code: string;
    constructor(code: string) { super(`substitute_owner_send_failed:${code}`); this.code = code; }
  }
  return { send: vi.fn(), SubstituteOwnerSendError };
});
vi.mock('../src/core/substitute-owner-reply.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/substitute-owner-reply.js')>(),
  sendSubstituteOwnerFinal: substituteOwnerMocks.send,
  SubstituteOwnerSendError: substituteOwnerMocks.SubstituteOwnerSendError,
}));
const uploadReplyFile = vi.fn(async (_appId: string, _file: { name: string; bytes: Buffer }) => 'file_reply');
const uploadImageMock = vi.fn(async (_appId: string, _image: string | Buffer) => 'img_v3_uploaded_preview');
const addReactionMock = vi.fn(async () => 'reaction_id');
const replyToDocCommentMock = vi.fn(async () => {});
const addCommentReactionCheckedMock = vi.fn(async () => ({ ok: true, identity: 'tenant' as const }));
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
  MessageUpdateExpiredError: class MessageUpdateExpiredError extends Error {
    constructor(id: string) { super(`expired: ${id}`); this.name = 'MessageUpdateExpiredError'; }
  },
}));

vi.mock('../src/im/lark/doc-comment.js', () => ({
  replyToDocComment: (...args: any[]) => replyToDocCommentMock(...args),
  chunkCommentText: vi.fn((content: string) => [content]),
  unsubscribeDocFile: vi.fn(async () => {}),
  addCommentReactionChecked: (...args: any[]) => addCommentReactionCheckedMock(...args),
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

vi.mock('../src/bot-registry.js', () => ({ normalizeCostDisplay: () => 'off', resolveCostDisplay: () => 'off', DEFAULT_COST_DISPLAY: 'off',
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

import {
  getDaemonReplyCardUsageSnapshot,
  getDaemonReplyCardRenderSnapshot,
  initWorkerPool,
  postTurnStartingCard,
  pruneSteerFanoutState,
  __testOnly_setupWorkerHandlers,
  sendWorkerInput,
  __testOnly_resetOrdinaryImDeliveries,
  setActiveSessionsRegistry,
  __testOnly_pumpFinalOutputHandoffs,
} from '../src/core/worker-pool.js';
import { MessageWithdrawnError, MessageUpdateExpiredError } from '../src/im/lark/client.js';
import { markRetryAttempt } from '../src/services/failed-turn-retry.js';
import { holdPurgeClickRollback, PURGE_CONTINUATION_WITHHELD, PURGE_IMAGES_NOT_APPLIED } from '../src/services/image-purge-recovery.js';
import { emitSessionLifecycleHook } from '../src/services/session-lifecycle-hooks.js';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
import type { WorkerToDaemon } from '../src/types.js';
import { EventEmitter } from 'node:events';
import { homedir, tmpdir } from 'node:os';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  acceptVcMeetingDelivery,
  applyVcMeetingMemberProjection,
  completeVcMeetingDelivery,
  failVcMeetingDelivery,
  markVcMeetingDeliveryAmbiguous,
  markVcMeetingDeliveryDispatched,
} from '../src/services/vc-meeting-delivery-store.js';
import { listVcMeetingActions } from '../src/services/vc-meeting-action-store.js';
import { listVcMeetingListenerMessageIds } from '../src/services/vc-meeting-listener-message-store.js';
import { getSessionUsageSnapshot } from '../src/core/cost-calculator.js';
import { getBot, getBotBrand, getBotClient, getOwnerOpenId, resolveBrandLabel, resolveReplyDelivery, resolveUsageDisplay } from '../src/bot-registry.js';
import { buildStreamingCard } from '../src/im/lark/card-builder.js';
import {
  clearMessageListenerRunPreviewStore,
  createMessageListenerRunPreview,
  getMessageListenerRunPreview,
  markMessageListenerRunPreviewTriggered,
} from '../src/services/message-listener-run-preview-store.js';

// Build a fake worker child process whose IPC `message` event we can fire
// manually, then wire it through setupWorkerHandlers via forkAdoptWorker.
// To keep this test focused on the retry pipeline (and avoid spawning a
// real fork), we exercise the case branch by invoking the registered
// listener directly.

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

function makeHermesDs(): DaemonSession {
  const ds = makeDs();
  ds.session.cliId = 'hermes';
  return ds;
}

function finalOutputMsg(): Extract<WorkerToDaemon, { type: 'final_output' }> {
  return { type: 'final_output', content: 'final answer', lastUuid: 'uuid-1', turnId: 'turn-1' };
}

function expectBodyOnlyMention(cardJson: string, openId: string): void {
  const card = JSON.parse(cardJson);
  const elements = card.body.elements as Array<any>;
  const footer = elements.find(element => element.element_id === 'botmux_reply_footer');
  expect(footer?.content ?? '').not.toContain(openId);
  expect(elements.some(element => element.element_id !== 'botmux_reply_footer'
    && typeof element.content === 'string' && element.content.includes(`<at id=${openId}></at>`))).toBe(true);
}

function listenerFinalOutputMsg(
  content = 'final answer',
): Extract<WorkerToDaemon, { type: 'final_output' }> {
  return {
    ...finalOutputMsg(),
    content: JSON.stringify({ decision: 'publish', content }),
  };
}

function seedReceiverReceipt(responseMode: 'silent' | 'listener_thread'): void {
  const memberKey = {
    listenerAppId: 'listener-app', meetingId: 'meeting-1', memberId: 'member-1', memberEpoch: 1,
  };
  expect(applyVcMeetingMemberProjection(config.session.dataDir, {
    ...memberKey,
    ownerBootId: 'owner-boot', ownerEpoch: 1, agentAppId: 'app_test', role: 'minutes',
    membershipGeneration: 1, status: 'active', responseMode, joinedAtIngestSeq: 0,
    capabilities: ['meeting.read', 'listener.output.request'], ownedSinks: [], sinkOwnerGeneration: 1,
    receiverSessionId: 'sid-final-out', outputChatId: 'oc_chat',
  })).toMatchObject({ ok: true });
  expect(acceptVcMeetingDelivery(config.session.dataDir, {
    ...memberKey,
    ownerBootId: 'owner-boot', ownerEpoch: 1, membershipGeneration: 1,
    deliveryKey: 'delivery-stable-key', inputHash: 'input-hash', fromSeq: 1, toSeq: 1,
    responseMode,
    listenerOutputProtocol: responseMode === 'listener_thread' ? 'decision_v1' : 'plain',
    receiverBootId: 'receiver-boot',
  })).toMatchObject({ kind: 'accepted' });
  expect(markVcMeetingDeliveryDispatched(config.session.dataDir, {
    ...memberKey, deliveryKey: 'delivery-stable-key',
  }, { receiverBootId: 'receiver-boot', workerGeneration: 1 })).toMatchObject({
    ok: true,
    receipt: { status: 'dispatched' },
  });
}

function seedSilentReceiverReceipt(): void {
  seedReceiverReceipt('silent');
}

const SCOPED_DEDUPE_KEY = 'sid-final-out:uuid-1';

afterAll(async () => {
  const { __testOnly_closeSkillFeedbackStores } = await import('../src/services/skill-feedback-store.js');
  await __testOnly_closeSkillFeedbackStores();
  rmSync(config.session.dataDir, { recursive: true, force: true });
});

import { setHideLocalAddressesResolver } from '../src/im/lark/local-address-switch.js';

// The local-address cases in this file are for bots that turned on
// BotConfig.hideLocalAddresses (default off; the off path is covered in
// test/local-address-egress.test.ts). The registry is mocked here, so the
// switch is answered directly.
setHideLocalAddressesResolver(() => true);

describe('Bridge final_output delivery (P2 retry)', () => {
  beforeEach(async () => {
    const { __testOnly_closeSkillFeedbackStores } = await import('../src/services/skill-feedback-store.js');
    await __testOnly_closeSkillFeedbackStores();
    vi.useFakeTimers();
    vi.clearAllMocks();
    uploadReplyFile.mockReset().mockResolvedValue('file_reply');
    uploadImageMock.mockReset().mockResolvedValue('img_v3_uploaded_preview');
    resolveAllowedUsersWithMapMock.mockImplementation(async (_appId: string, entries: string[]) => ({
      resolved: entries,
      map: new Map(entries.map(entry => [entry, entry])),
      entryStatus: new Map(entries.map(entry => [entry, 'resolved' as const])),
    }));
    vi.mocked(getBot).mockReturnValue({
      config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code' },
      resolvedAllowedUsers: [],
      botOpenId: 'ou_bot',
      botName: 'TestBot',
    } as any);
    // clearAllMocks wipes the factory return; re-arm footer mode so the
    // positive usage-render tests see footer usage (individual tests override).
    vi.mocked(resolveUsageDisplay).mockReturnValue('footer');
    rmSync(config.session.dataDir, { recursive: true, force: true });
    mkdirSync(config.session.dataDir, { recursive: true, mode: 0o700 });
  });

  afterEach(async () => {
    const { setDurableBridgeFinalOutputHandler } = await import('../src/core/worker-pool.js');
    setDurableBridgeFinalOutputHandler(undefined);
    __testOnly_resetOrdinaryImDeliveries();
    const { __testOnly_closeSkillFeedbackStores } = await import('../src/services/skill-feedback-store.js');
    await __testOnly_closeSkillFeedbackStores();
    // Cancel queued 1200 ms tool-card timers before the data dir is removed so
    // a flush from a finished test can neither race the rmdir nor land in the
    // next test's dir (same contract as unified-native-cot's teardown).
    const { __testOnlyDrainTurnReplyTools } = await import('../src/core/turn-reply-card.js');
    await __testOnlyDrainTurnReplyTools();
    setActiveSessionsRegistry(undefined);
    rmSync(config.session.dataDir, { recursive: true, force: true });
    clearMessageListenerRunPreviewStore();
    linkRefRuntime.current = undefined;
    vi.useRealTimers();
  });

  it.each([['hello', 'text'], ['- first\n- second', 'post']])(
    'keeps the first bubble across a timeout and a toggle (%s)', async (content, type) => {
      const ds = makeDs();
      ds.adoptedFrom = undefined;
      ds.session.larkAppId = 'app_test';
      ds.chatType = ds.session.chatType = 'p2p';
      const bot = getBot('app_test');
      bot.config.adaptiveReplies = true;
      const sessionReply = vi.fn().mockRejectedValueOnce(new Error('timeout')).mockResolvedValue('om_delivered');
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => config.session.dataDir, getActiveCount: () => 1, closeSession: vi.fn() });
      const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
      deliver(ds, { ...finalOutputMsg(), content, turnId: 'om_source' }, 'tag', 0);
      await vi.advanceTimersByTimeAsync(0);
      bot.config.adaptiveReplies = false;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(sessionReply.mock.calls.map(call => call[2])).toEqual([type, type]);
      expect(sessionReply.mock.calls[0][1]).toBe(sessionReply.mock.calls[1][1]);
      expect(ds.turnTerminalCarriers?.get('om_source')?.kind).toBe('non_patchable');
    });

  async function emitDshFollowUp(ds: DaemonSession, output: Record<string, unknown>): Promise<string> {
    const msg = { ...finalOutputMsg(), ...output, sessionId: ds.session.sessionId } as any;
    const snapshot = outputSnapshot(ds.larkAppId, msg);
    (ds.worker as any).emit('message', {
      ...msg,
      handoff: { version: 2, token: 'tok-dsh-follow-up', id: snapshot.id, fingerprint: snapshot.fingerprint },
    });
    const journal = outputDeliveryJournal(config.session.dataDir, ds.larkAppId);
    await vi.waitFor(() => {
      expect(['settled', 'rejected']).toContain(journal.read(snapshot.id)?.state);
    }, { timeout: 10_000, interval: 20 });
    return snapshot.id;
  }

  function armDshFollowUp(turnId: string, appId = 'app_test', v2 = true) {
    vi.useRealTimers();
    const sessionReply = vi.fn()
      .mockResolvedValueOnce('om_initial_answer')
      .mockResolvedValueOnce('om_autonomous_answer');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.larkAppId = appId;
    ds.session.larkAppId = appId;
    ds.session.cliId = 'dsh';
    ds.currentTurnId = turnId;
    ds.initConfig = v2
      ? { ...(ds.initConfig ?? {}), finalOutputHandoff: { version: 2, token: 'tok-dsh-follow-up' } } as any
      : undefined;
    vi.mocked(getBot).mockReturnValue({
      config: { larkAppId: appId, larkAppSecret: 'secret', cliId: 'dsh' },
      resolvedAllowedUsers: [], botOpenId: 'ou_bot', botName: 'TestBot',
    } as any);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    return { ds, sessionReply };
  }

  function dshFollowUpOutput(turnId: string, nativeTurn = 2) {
    const followUpId = `session-test:${nativeTurn}`;
    return {
      turnId: `late-recovery-dsh-${followUpId}`, replyTurnId: turnId,
      lastUuid: `dsh-follow-up:${followUpId}`, dshFollowUp: true as const,
      content: 'AUTONOMOUS_FINAL',
    };
  }

  it.each([false, true])('delivers DSH autonomous output with an independent IM receipt (v2=%s)', async v2 => {
    const turnId = 'om_dsh_goal';
    const { ds, sessionReply } = armDshFollowUp(turnId, 'app_test', v2);
    const journal = outputDeliveryJournal(config.session.dataDir, ds.larkAppId);
    const first = { ...finalOutputMsg(), sessionId: ds.session.sessionId, turnId, replyTurnId: turnId,
      lastUuid: turnId, content: 'INITIAL_TRANSITION' };
    let secondId: string;
    if (v2) {
      await emitDshFollowUp(ds, first);
      secondId = await emitDshFollowUp(ds, dshFollowUpOutput(turnId));
    } else {
      (ds.worker as any).emit('message', first);
      await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledTimes(1), { timeout: 10_000 });
      const second = { ...first, ...dshFollowUpOutput(turnId), sessionId: ds.session.sessionId };
      secondId = outputSnapshot(ds.larkAppId, second).id;
      (ds.worker as any).emit('message', second);
      await vi.waitFor(() => expect(journal.read(secondId)?.state).toBe('settled'), { timeout: 10_000 });
    }
    expect(sessionReply).toHaveBeenCalledTimes(2);
    expect(String(sessionReply.mock.calls[1][1])).toContain('AUTONOMOUS_FINAL');
    expect(journal.read(secondId)?.receipt).toMatchObject({ status: 'delivered', messageId: 'om_autonomous_answer' });
  });

  it('does not reuse an earlier protected receipt for a DSH autonomous effect', async () => {
    const turnId = 'om_dsh_protected';
    const appId = 'cli_test';
    const { ds, sessionReply } = armDshFollowUp(turnId, appId);
    ds.session.protectedResults = true;
    const { ProtectedResultStore } = await import('../src/services/protected-result-store.js');
    const store = new ProtectedResultStore(config.session.dataDir);
    const context = {
      appId, pluginId: 'report', sessionId: ds.session.sessionId, turnId,
      ownerUnionId: 'on_owner', chatId: 'oc_chat', rootMessageId: 'om_root', responseKind: 'final' as const,
    };
    store.begin(context, 'goal-first', 'a'.repeat(64));
    store.update(context, 'goal-first', { message: { messageId: 'om_protected_first', kind: 'primary' }, status: 'delivered' });
    await emitDshFollowUp(ds, { turnId, replyTurnId: turnId, lastUuid: turnId, content: 'INITIAL_TRANSITION' });
    expect(sessionReply).not.toHaveBeenCalled();
    const secondId = await emitDshFollowUp(ds, dshFollowUpOutput(turnId));
    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(String(sessionReply.mock.calls[0][1])).toContain('AUTONOMOUS_FINAL');
    expect(outputDeliveryJournal(config.session.dataDir, appId).read(secondId)?.receipt?.messageId)
      .not.toBe('om_protected_first');
  });

  it('does not resolve a completed HTTP wait again for DSH autonomous output', async () => {
    const turnId = 'trg_dsh_wait';
    const { ds, sessionReply } = armDshFollowUp(turnId);
    outputDeliveryJournal(config.session.dataDir, ds.larkAppId)
      .rememberSink(ds.session.sessionId, turnId, { kind: 'http', mode: 'wait' });
    const resolutions: string[] = [];
    ds.pendingWaitPromises = new Map([[turnId, {
      resolve: (text: string) => {
        resolutions.push(text);
        ds.pendingWaitPromises?.delete(turnId);
      },
    }]]);
    await emitDshFollowUp(ds, { turnId, replyTurnId: turnId, lastUuid: turnId, content: 'INITIAL_TRANSITION' });
    const secondId = await emitDshFollowUp(ds, dshFollowUpOutput(turnId));
    expect(resolutions).toEqual(['INITIAL_TRANSITION']);
    expect(sessionReply).not.toHaveBeenCalled();
    expect(outputDeliveryJournal(config.session.dataDir, ds.larkAppId).read(secondId)?.receipt?.status)
      .toBe('suppressed');
  });

  it('does not let a V1 DSH follow-up resolve an HTTP wait left open by an empty first final', async () => {
    const turnId = 'trg_dsh_wait_v1_empty';
    const { ds, sessionReply } = armDshFollowUp(turnId, 'app_test', false);
    const journal = outputDeliveryJournal(config.session.dataDir, ds.larkAppId);
    journal.rememberSink(ds.session.sessionId, turnId, { kind: 'http', mode: 'wait' });
    const resolutions: string[] = [];
    ds.pendingWaitPromises = new Map([[turnId, {
      resolve: (text: string) => {
        resolutions.push(text);
        ds.pendingWaitPromises?.delete(turnId);
      },
    }]]);
    // An empty first final is suppressed before delivery, so the HTTP waiter
    // is still open when the autonomous follow-up arrives.
    const empty = { ...finalOutputMsg(), sessionId: ds.session.sessionId, turnId, replyTurnId: turnId,
      lastUuid: turnId, content: '   ' };
    const followUp = { ...empty, ...dshFollowUpOutput(turnId) };
    (ds.worker as any).emit('message', empty);
    await new Promise(resolve => setTimeout(resolve, 300));
    (ds.worker as any).emit('message', followUp);
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(resolutions).toEqual([]);
    expect(sessionReply).not.toHaveBeenCalled();
    expect(ds.pendingWaitPromises?.has(turnId)).toBe(true);
  });

  it('does not overwrite a completed HTTP async result or notify twice for DSH autonomous output', async () => {
    const turnId = 'trg_dsh_goal';
    const { ds, sessionReply } = armDshFollowUp(turnId);
    ds.asyncTriggerResults = new Map([[turnId, { status: 'pending', createdAt: 1 }]]);
    asyncTriggerStore.recordPending(ds.session.sessionId, turnId, 1, ds.larkAppId);
    const transitions: any[] = [];
    asyncTriggerStore.setAsyncTriggerSettlementObserver(event => { transitions.push(event); });
    try {
      await emitDshFollowUp(ds, { turnId, replyTurnId: turnId, lastUuid: turnId, content: 'INITIAL_TRANSITION' });
      const secondId = await emitDshFollowUp(ds, dshFollowUpOutput(turnId));
      expect(asyncTriggerStore.lookup(ds.session.sessionId, turnId)?.result)
        .toMatchObject({ status: 'completed', content: 'INITIAL_TRANSITION' });
      expect(transitions.map(event => event.content)).toEqual(['INITIAL_TRANSITION']);
      expect(sessionReply).not.toHaveBeenCalled();
      expect(outputDeliveryJournal(config.session.dataDir, ds.larkAppId).read(secondId)?.receipt?.status)
        .toBe('suppressed');
    } finally {
      asyncTriggerStore.setAsyncTriggerSettlementObserver(undefined);
    }
  });

  it('routes a substitute final through the owner bridge without a duplicate Bot card', async () => {
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.scope = 'chat';
    ds.session.scope = 'chat';
    ds.session.larkAppId = 'app_test';
    ds.session.replyTargets = {
      'turn-1': { rootMessageId: 'om_root', quoteOnly: true, substitute: true, substituteOwnerDelivery: true, substituteOwnerQuote: true, updatedAt: new Date().toISOString() },
    };
    vi.mocked(getBot).mockReturnValue({
      config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code', substituteMode: { replyAsOwner: true, replyMode: 'quote' } },
      resolvedAllowedUsers: [], botOpenId: 'ou_bot', botName: 'TestBot',
    } as any);
    substituteOwnerMocks.send.mockResolvedValue({ messageId: 'om_owner', pluginId: 'generic_bridge' });
    const sessionReply = vi.fn(async () => 'om_bot_should_not_exist');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const complete = vi.fn();
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
    deliver(ds, finalOutputMsg(), 'tag', 0, complete);
    await vi.runAllTimersAsync();
    expect(substituteOwnerMocks.send).toHaveBeenCalledWith(expect.objectContaining({
      text: 'final answer',
      target: { mode: 'quote', rootMessageId: 'om_root' },
    }));
    expect(sessionReply).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(complete).toHaveBeenCalledWith(true, 'om_owner'));
  });

  it.each([true, false])('freezes the personal signature across retries (explicit reply model %s)', async explicit => {
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.session.cliId = 'codex-app';
    ds.activeModel = 'gpt-6.2-sol';
    ds.activeReasoningEffort = 'medium';
    const policy = { personal: true, ownerSendSignature: 'AI · {{model}} · {{effort}} · {{duration}}' };
    ds.session.replyTargets = {
      'turn-1': { updatedAt: new Date().toISOString(), substituteOwnerDelivery: true, substituteOwnerPolicy: policy },
    };
    substituteOwnerMocks.send.mockRejectedValueOnce(new Error('transient')).mockResolvedValue({ messageId: 'om_owner' });
    initWorkerPool({ sessionReply: vi.fn(), getSessionWorkingDir: () => config.session.dataDir, getActiveCount: () => 1, closeSession: vi.fn() });
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
    const runtime = explicit ? { replyModel: 'gpt-6.3-astra', replyReasoningEffort: 'high' } : {};
    deliver(ds, { ...finalOutputMsg(), ...runtime, durationMs: 12000 }, 'tag', 0);
    await vi.advanceTimersByTimeAsync(0);
    ds.activeModel = 'next-model';
    ds.activeReasoningEffort = 'low';
    await vi.advanceTimersByTimeAsync(5000);
    const expected = explicit ? 'AI · GPT-6.3 Astra · high · 12s' : 'AI · GPT-6.2 Sol · medium · 12s';
    expect(substituteOwnerMocks.send.mock.calls.map(([input]) => input.ownerPolicy.ownerSendSignature))
      .toEqual([expected, expected]);
    expect(policy.ownerSendSignature).toContain('{{model}}');
  });

  it.each(['delivered', 'failed'] as const)('uses the original personal reply turn for synthetic final output and closes a working card: %s', async outcome => {
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.scope = ds.session.scope = 'chat';
    ds.currentTurnId = 'turn-1';
    ds.lastScreenStatus = 'working';
    ds.streamCardId = 'om_owner_card';
    ds.streamCardNonce = 'owner-nonce';
    ds.session.ownerDmStreamCard = {
      messageId: 'om_owner_card', turnId: 'turn-1', ownerOpenId: 'ou_owner', nonce: 'owner-nonce',
    };
    ds.session.replyTargets = {
      'turn-1': {
        rootMessageId: 'om_root', substitute: true, substituteOwnerDelivery: true,
        substituteOwnerPolicy: {
          personal: true,
          personalOwner: { openId: 'ou_owner' },
          ownerDmCard: { chatType: 'group', chatName: 'Example Group', senderName: 'Example Sender', questionSummary: 'Private question' },
        },
        updatedAt: new Date().toISOString(),
      },
    };
    if (outcome === 'delivered') substituteOwnerMocks.send.mockResolvedValue({ messageId: 'om_owner' });
    else substituteOwnerMocks.send.mockRejectedValue(new substituteOwnerMocks.SubstituteOwnerSendError('owner_not_authorized'));
    initWorkerPool({ sessionReply: vi.fn(), getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    updateMessageMock.mockClear();
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');

    deliver(ds, {
      ...finalOutputMsg(),
      turnId: 'late-recovery-synthetic',
      replyTurnId: 'turn-1',
      lastUuid: 'late-recovery-synthetic',
    }, 'tag', 0);
    await vi.runAllTimersAsync();

    expect(updateMessageMock).toHaveBeenCalledWith('app_test', 'om_owner_card', '{}', expect.anything());
    const calls = vi.mocked(buildStreamingCard).mock.calls;
    expect(calls.at(-1)?.[5]).toBe('idle');
    expect(calls.at(-1)?.[19]).toMatchObject({
      ownerDelivery: {
        status: outcome,
        ...(outcome === 'failed' ? { reason: 'owner_not_authorized' } : {}),
      },
    });
    expect(calls.at(-1)?.[0]).toMatchObject({
      personalSubstituteOwnerDm: {
        chatType: 'group', chatName: 'Example Group', senderName: 'Example Sender', questionSummary: 'Private question',
      },
    });
    expect(ds.session.replyTargets['turn-1']!.ownerDmCardSettlement).toBeUndefined();
  });

  it('applies the local-address outbound policy to substitute owner text', async () => {
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.scope = 'chat';
    ds.session.scope = 'chat';
    ds.session.larkAppId = 'app_test';
    ds.session.replyTargets = {
      'turn-1': { rootMessageId: 'om_root', substitute: true, substituteOwnerDelivery: true, updatedAt: new Date().toISOString() },
    };
    vi.mocked(getBot).mockReturnValue({
      config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code', hideLocalAddresses: true, substituteMode: { replyAsOwner: true } },
      resolvedAllowedUsers: [], botOpenId: 'ou_bot', botName: 'TestBot',
    } as any);
    substituteOwnerMocks.send.mockResolvedValue({ messageId: 'om_owner', pluginId: 'generic_bridge' });
    initWorkerPool({ sessionReply: vi.fn(async () => 'om_bot_should_not_exist'), getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const complete = vi.fn();
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
    deliver(ds, { ...finalOutputMsg(), content: 'local http://localhost:3000/report public https://example.com/report' }, 'tag', 0, complete);
    await vi.runAllTimersAsync();
    const text = substituteOwnerMocks.send.mock.calls[0]?.[0]?.text as string;
    expect(text).not.toContain('localhost:3000');
    expect(text).toContain('https://example.com/report');
    await vi.waitFor(() => expect(complete).toHaveBeenCalledWith(true, 'om_owner'));
  });

  it.each(['minimax', 'claude-code'])('leaves complete platform owner text for local wire sizing (%s)', async cliId => {
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.scope = ds.session.scope = 'chat';
    ds.session.larkAppId = 'app_test';
    ds.session.cliId = cliId;
    ds.session.replyTargets = {
      'turn-1': { rootMessageId: 'om_root', substitute: true, substituteOwnerDelivery: true,
        substituteOwnerPolicy: { personal: true, transport: 'platform', replyFormat: 'card', personalOwner: { openId: 'ou_owner' },
          personalBridge: { providerChatId: ds.chatId, source: { internal: true, prefixedRequest: true, chatType: 'group',
            messageId: 'om_root', replyTarget: { mode: 'thread', rootMessageId: 'om_root' } } } },
        updatedAt: new Date().toISOString() },
    };
    vi.mocked(getBot).mockReturnValue({
      config: { larkAppId: 'app_test', cliId }, resolvedAllowedUsers: [], botOpenId: 'ou_bot', botName: 'TestBot',
    } as any);
    substituteOwnerMocks.send.mockResolvedValue({ messageId: 'om_owner' });
    const sessionReply = vi.fn();
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const complete = vi.fn();
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
    const content = '合成'.repeat(23_000) + '结束';
    deliver(ds, { ...finalOutputMsg(), content }, 'tag', 0, complete);
    await vi.runAllTimersAsync();
    await vi.waitFor(() => expect(complete).toHaveBeenCalledWith(true, 'om_owner'), { timeout: 10_000 });
    expect(substituteOwnerMocks.send).toHaveBeenCalledOnce();
    const input = substituteOwnerMocks.send.mock.calls[0][0];
    expect(input.text).toBe(content);
    expect(input.attachments).toBeUndefined();
    expect(uploadReplyFile).not.toHaveBeenCalled();
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it.each(['minimax', 'claude-code'])('delivers an oversized substitute owner final as a reply.md attachment without a Bot upload (%s)', async cliId => {
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.scope = 'chat';
    ds.session.scope = 'chat';
    ds.session.larkAppId = 'app_test';
    ds.session.cliId = cliId;
    ds.session.replyTargets = {
      'turn-1': { rootMessageId: 'om_root', substitute: true, substituteOwnerDelivery: true, updatedAt: new Date().toISOString() },
    };
    vi.mocked(getBot).mockReturnValue({
      config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId, substituteMode: { replyAsOwner: true } },
      resolvedAllowedUsers: [], botOpenId: 'ou_bot', botName: 'TestBot',
    } as any);
    substituteOwnerMocks.send.mockResolvedValue({ messageId: 'om_owner_file', pluginId: 'generic_bridge' });
    const sessionReply = vi.fn(async () => 'om_bot_should_not_exist');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const complete = vi.fn();
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
    deliver(ds, { ...finalOutputMsg(), content: 'x'.repeat(140_000) }, 'tag', 0, complete);
    await vi.runAllTimersAsync();
    // Completion also awaits durable final-output persistence. Full-suite I/O
    // contention can push that real work past waitFor's one-second default.
    await vi.waitFor(() => expect(complete).toHaveBeenCalled(), { timeout: 10_000 });

    const input = substituteOwnerMocks.send.mock.calls[0]?.[0];
    expect(input.text).toBe('reply.md');
    expect(input.attachments).toHaveLength(1);
    const attachment = input.attachments[0];
    expect(attachment).toMatchObject({ kind: 'file', name: 'reply.md', mimeType: 'text/markdown', size: 140_000 });
    expect(Buffer.from(attachment.dataBase64, 'base64').toString()).toHaveLength(140_000);
    expect(uploadReplyFile).not.toHaveBeenCalled();
    expect(sessionReply).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(complete).toHaveBeenCalledWith(true, 'om_owner_file'));
  });

  it.each(['minimax', 'atomcode', 'qodercli'])('keeps an oversized native private-Bot final as user-token text without reply.md (%s)', async cliId => {
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.scope = 'chat';
    ds.session.scope = 'chat';
    ds.session.larkAppId = 'app_test';
    ds.session.cliId = cliId;
    ds.session.replyTargets = {
      'turn-1': {
        rootMessageId: 'om_root', substitute: true, substituteOwnerDelivery: true, updatedAt: new Date().toISOString(),
        substituteOwnerPolicy: { personal: true, transport: 'private-bot', personalOwner: { openId: 'ou_owner' } },
      },
    };
    vi.mocked(getBot).mockReturnValue({
      config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId, substituteMode: { replyAsOwner: true } },
      resolvedAllowedUsers: [], botOpenId: 'ou_bot', botName: 'TestBot',
    } as any);
    substituteOwnerMocks.send.mockResolvedValue({ messageId: 'om_native_long' });
    const sessionReply = vi.fn(async () => 'om_bot_should_not_exist');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const complete = vi.fn();
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
    const content = 'x'.repeat(30_001);
    deliver(ds, { ...finalOutputMsg(), content }, 'tag', 0, complete);
    await vi.runAllTimersAsync();

    const input = substituteOwnerMocks.send.mock.calls[0]?.[0];
    expect(input.text).toBe(content);
    expect(input.attachments).toBeUndefined();
    expect(sessionReply).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(complete).toHaveBeenCalledWith(true, 'om_native_long'), { timeout: 10_000 });
  });

  it('hides personal work cards even at cold start and keeps ordinary topic cards', async () => {
    const { freezeSubstituteSessionPolicy } = await import('../src/core/substitute-mode-policy.js');
    const { streamingStatusCardSuppressed } = await import('../src/core/worker-pool.js');
    const { streamingCardDisabledFor } = await import('../src/core/turn-reaction-receipt.js');
    const ds = makeDs();
    ds.scope = 'thread';
    ds.streamingCardForced = true;
    freezeSubstituteSessionPolicy(ds.session, { replyAsOwner: true, ownerPolicy: { personal: true } });
    expect(streamingStatusCardSuppressed(ds)).toBe(true);
    const updatedAt = new Date().toISOString();
    ds.session.replyTargets = {
      direct: { updatedAt },
      twin: {
        updatedAt,
        substituteOwnerDelivery: true,
        substituteOwnerPolicy: {
          personal: true,
          personalBridge: {
            providerChatId: ds.chatId,
            source: { chatType: 'group', messageId: 'twin', nativeGroup: true },
          },
        },
      },
    };
    ds.currentTurnId = 'direct';
    for (const hidden of [streamingStatusCardSuppressed, streamingCardDisabledFor]) {
      expect(hidden(ds, 'twin')).toBe(true);
      expect(hidden(ds, 'direct')).toBe(false);
    }
  });

  it('settles signed owner rejection once across replay without posting the answer or blocking the next turn', async () => {
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.scope = 'thread';
    ds.session.cliId = 'codex-app';
    ds.session.substituteOwnerSession = true;
    ds.session.replyTargets = {
      twin: { updatedAt: new Date().toISOString(), substituteOwnerDelivery: true, substituteOwnerPolicy: { personal: true } },
    };
    ds.session.codexAppDispatchLedger = [
      { dispatchId: 'dispatch-twin', turnId: 'twin', state: 'prepared', content: 'A',
        replyTarget: { mode: 'thread', rootMessageId: 'om_root' } },
      { dispatchId: 'dispatch-b', turnId: 'turn-b', state: 'accepted', content: 'B' },
    ];
    substituteOwnerMocks.send.mockRejectedValue(new substituteOwnerMocks.SubstituteOwnerSendError('owner_not_authorized'));
    const sessionReply = vi.fn().mockResolvedValue('om_notice');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => config.session.dataDir, getActiveCount: () => 1, closeSession: vi.fn() });
    const worker = ds.worker as any;
    __testOnly_setupWorkerHandlers(ds, worker);
    for (const requestId of ['initial', 'replay']) {
      worker.emit('message', { ...finalOutputMsg(), sessionId: ds.session.sessionId, turnId: 'twin',
        codexAppSettlement: { requestId, generation: 'generation-1', seq: 1, dispatchId: 'dispatch-twin' } });
      await vi.advanceTimersByTimeAsync(35_000);
      await vi.waitFor(() => expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({
        type: 'codex_app_dispatch_persisted', requestId, ok: true,
      })));
    }
    expect(ds.session.codexAppDispatchLedger?.[0]?.turnId).toBe('turn-b');
    expect(substituteOwnerMocks.send).toHaveBeenCalledTimes(1);
    expect(sessionReply).toHaveBeenCalledOnce();
    expect(sessionReply.mock.calls[0][1]).not.toContain('final answer');
    expect(sessionReply.mock.calls[0][5]).toMatchObject({ responseKind: 'auxiliary' });
    const journal = new OutputDeliveryJournal(config.session.dataDir, ds.larkAppId);
    try {
      expect(journal.settled(ds.session.sessionId, 'twin')[0]).toMatchObject({
        ownerSendFailure: 'owner_not_authorized', receipt: { status: 'suppressed' },
      });
    } finally { journal.close(); }
  });

  function durableOwnerFixture(scope: 'chat' | 'thread', sessionReply: ReturnType<typeof vi.fn>, required = false) {
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.scope = scope;
    ds.session.scope = scope;
    ds.session.larkAppId = 'app_test';
    if (scope === 'thread') {
      ds.session.cliId = 'codex-app';
      ds.session.substituteOwnerSession = true;
    }
    ds.session.replyTargets = {
      'turn-1': {
        rootMessageId: 'om_root', substitute: true, substituteOwnerDelivery: true,
        updatedAt: new Date().toISOString(),
        ...(scope === 'thread' ? { substituteOwnerPolicy: { personal: true as const } } : {}),
      },
    };
    vi.mocked(getBot).mockReturnValue({
      config: {
        larkAppId: 'app_test', larkAppSecret: 'secret',
        cliId: scope === 'thread' ? 'codex-app' : 'claude-code', substituteMode: { replyAsOwner: true },
      },
      resolvedAllowedUsers: required ? ['ou_sender'] : [], botOpenId: 'ou_bot', botName: 'TestBot',
    } as any);
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const output = { ...finalOutputMsg(), sessionId: ds.session.sessionId };
    const target = { mode: 'thread' as const, rootMessageId: 'om_root' };
    const journal = new OutputDeliveryJournal(config.session.dataDir, ds.larkAppId);
    const record = journal.accept(outputSnapshot(ds.larkAppId, output), {
      kind: 'im', context: { target, ...(required ? { sourceMessageId: output.turnId, requesterOpenId: 'ou_sender' } : {}) } as any,
      ...(required ? { recoverEmptyReply: true, answerRequired: true } : {}), chatId: ds.chatId, chatType: 'group',
    });
    return { ds, output, target, journal, record };
  }

  it('durable owner failure: retries a definite pre-provider transient error through the real journal', async () => {
    const sessionReply = vi.fn(async () => 'om_unexpected_failure_notice');
    const fixture = durableOwnerFixture('chat', sessionReply);
    substituteOwnerMocks.send.mockImplementation(async (input: any) => {
      if (substituteOwnerMocks.send.mock.calls.length === 1) {
        input.effectHooks?.providerRequestNotDelivered();
        throw new substituteOwnerMocks.SubstituteOwnerSendError('credential_grant_unavailable');
      }
      input.effectHooks?.beforeProviderEffect();
      input.effectHooks?.providerRequestStarted();
      return { messageId: 'om_owner_after_transient' };
    });
    try {
      const settled = vi.fn();
      const error = vi.fn();
      const { __testOnly_deliverFinalOutputWithOutputControl: deliver } = await import('../src/core/worker-pool.js');
      const run = new OutputDeliveryCoordinator(fixture.journal).deliver(fixture.record, {
        owns: () => true, settled, error,
        process: (_record, control) => deliver(fixture.ds, fixture.output, 'owner-transient', control, fixture.target),
      });
      await vi.advanceTimersByTimeAsync(40_000);
      await run;
      expect(error).not.toHaveBeenCalled();
      expect(substituteOwnerMocks.send).toHaveBeenCalledTimes(2);
      expect(sessionReply).not.toHaveBeenCalled();
      expect(settled).toHaveBeenCalledWith(expect.objectContaining({
        state: 'settled', receipt: expect.objectContaining({ status: 'delivered', messageId: 'om_owner_after_transient' }),
      }));
    } finally { fixture.journal.close(); }
  });

  it('durable plugin owner uncertainty stops without a third empty outer attempt', async () => {
    const sessionReply = vi.fn(async () => 'om_plugin_uncertain_notice');
    const fixture = durableOwnerFixture('chat', sessionReply);
    substituteOwnerMocks.send.mockImplementation(async (input: any) => {
      input.effectHooks?.beforeProviderEffect();
      input.effectHooks?.providerRequestStarted();
      throw new substituteOwnerMocks.SubstituteOwnerSendError('plugin_im_user_bridge_http_status:503');
    });
    try {
      const error = vi.fn();
      const { __testOnly_deliverFinalOutputWithOutputControl: deliver } = await import('../src/core/worker-pool.js');
      const run = new OutputDeliveryCoordinator(fixture.journal).deliver(fixture.record, {
        owns: () => true, settled: vi.fn(), error,
        process: (_record, control) => deliver(fixture.ds, fixture.output, 'owner-plugin-uncertain', control, fixture.target),
      });
      await vi.advanceTimersByTimeAsync(40_000);
      await run;
      expect(error).not.toHaveBeenCalled();
      expect(substituteOwnerMocks.send).toHaveBeenCalledOnce();
      expect(sessionReply).toHaveBeenCalledOnce();
      expect(sessionReply.mock.calls[0][1]).toContain('delivery_uncertain');
      expect(fixture.journal.read(fixture.record.id)).toMatchObject({
        ownerSendFailure: 'delivery_uncertain', ownerFailureNoticeDone: true,
      });
    } finally { fixture.journal.close(); }
  });

  it('durable platform owner delivery retries a network failure with the identical Lark uuid and body', async () => {
    const sessionReply = vi.fn(async () => 'om_unexpected_failure_notice');
    const fixture = durableOwnerFixture('thread', sessionReply);
    fixture.ds.session.replyTargets!['turn-1']!.substituteOwnerPolicy = {
      personal: true, transport: 'platform', personalOwner: { unionId: 'on_owner' },
    };
    const post = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('socket closed'), { code: 'ECONNRESET' }))
      .mockResolvedValueOnce({ status: 200, json: { code: 0, data: { message_id: 'om_owner_after_network' } } });
    const requestGrant = vi.fn(async () => ({
      ok: true as const,
      value: {
        tool: 'lark-cli' as const, unionId: 'on_owner', expiresAt: Date.now() + 60_000,
        variables: { LARKSUITE_CLI_APP_ID: 'cli_platform', LARKSUITE_CLI_USER_ACCESS_TOKEN: 'user-token-fixture' },
        grantedScopes: ['im:message.send_as_user'],
      },
    }));
    const actual = await vi.importActual<typeof import('../src/core/substitute-owner-reply.js')>('../src/core/substitute-owner-reply.js');
    const global = {
      plugins: [], personalSubstitute: { enabled: true, targetBotAppId: fixture.ds.larkAppId, transport: 'platform' as const },
    };
    substituteOwnerMocks.send.mockImplementation(async (input: any) => actual.sendSubstituteOwnerFinal({
      ...input, global, readLiveGlobal: () => global, platform: { requestGrant, post },
    }));
    try {
      const settled = vi.fn();
      const error = vi.fn();
      const { __testOnly_deliverFinalOutputWithOutputControl: deliver } = await import('../src/core/worker-pool.js');
      const run = new OutputDeliveryCoordinator(fixture.journal).deliver(fixture.record, {
        owns: () => true, settled, error,
        process: (_record, control) => deliver(fixture.ds, fixture.output, 'owner-platform-network', control, fixture.target),
      });
      await vi.advanceTimersByTimeAsync(25_000);
      await run;
      expect(error).not.toHaveBeenCalled();
      expect(sessionReply).not.toHaveBeenCalled();
      expect(post).toHaveBeenCalledTimes(2);
      expect(post.mock.calls[1][0]).toBe(post.mock.calls[0][0]);
      expect(JSON.stringify(post.mock.calls[1][1])).toBe(JSON.stringify(post.mock.calls[0][1]));
      expect(post.mock.calls[0][1].uuid).toMatch(/^bm1_[a-f0-9]{46}$/);
      expect(settled).toHaveBeenCalledWith(expect.objectContaining({
        state: 'settled', receipt: expect.objectContaining({ status: 'delivered', messageId: 'om_owner_after_network' }),
      }));
    } finally { fixture.journal.close(); }
  });

  it('durable owner failure: replays only the auxiliary notice after a crash follows its marker', async () => {
    const sessionReply = vi.fn(async () => 'om_recovered_failure_notice');
    const fixture = durableOwnerFixture('thread', sessionReply);
    substituteOwnerMocks.send.mockResolvedValue({ messageId: 'om_answer_must_not_replay' });
    const oldOwner = fixture.journal.newOwner();
    expect(fixture.journal.claim(fixture.record.id, oldOwner)).toBe(true);
    expect(fixture.journal.recordOwnerSendFailure(fixture.record.id, oldOwner, 'owner_not_authorized')).toBe(true);
    fixture.journal.close(); // Persisted marker, then process death before notice/settlement.
    await vi.advanceTimersByTimeAsync(61_000);
    const recovered = new OutputDeliveryJournal(config.session.dataDir, fixture.ds.larkAppId);
    try {
      const settled = vi.fn();
      const error = vi.fn();
      const { __testOnly_deliverFinalOutputWithOutputControl: deliver } = await import('../src/core/worker-pool.js');
      await new OutputDeliveryCoordinator(recovered).deliver(recovered.read(fixture.record.id)!, {
        owns: () => true, settled, error,
        process: (_record, control) => deliver(fixture.ds, fixture.output, 'owner-crash-recovery', control, fixture.target),
      });
      expect(error).not.toHaveBeenCalled();
      expect(substituteOwnerMocks.send).not.toHaveBeenCalled();
      expect(sessionReply).toHaveBeenCalledOnce();
      expect(sessionReply.mock.calls[0][1]).toContain('owner_not_authorized');
      expect(sessionReply.mock.calls[0][1]).not.toContain('final answer');
      expect(sessionReply.mock.calls[0][5]).toMatchObject({
        responseKind: 'auxiliary', sourceSessionId: fixture.ds.session.sessionId, replyTarget: fixture.target,
      });
      expect(settled).toHaveBeenCalledWith(expect.objectContaining({
        state: 'settled', receipt: expect.objectContaining({ status: 'suppressed' }),
      }));
    } finally { recovered.close(); }
  });

  it('durable owner failure: the production Direct pump retries a failed notice with the same UUID', async () => {
    const sessionReply = vi.fn()
      .mockRejectedValueOnce(new Error('temporary notice failure'))
      .mockResolvedValue('om_recovered_notice');
    const fixture = durableOwnerFixture('thread', sessionReply);
    substituteOwnerMocks.send.mockRejectedValue(new substituteOwnerMocks.SubstituteOwnerSendError('owner_not_authorized'));
    try {
      __testOnly_setupWorkerHandlers(fixture.ds, fixture.ds.worker as any);
      (fixture.ds.worker as any).emit('message', fixture.output);
      await vi.advanceTimersByTimeAsync(35_000);
      expect(substituteOwnerMocks.send).toHaveBeenCalledTimes(1);
      expect(sessionReply).toHaveBeenCalledOnce();
      expect(fixture.journal.read(fixture.record.id)).toMatchObject({
        state: 'blocked', ownerSendFailure: 'owner_not_authorized',
      });
      const firstNoticeUuid = sessionReply.mock.calls[0][5]?.uuid;
      expect(firstNoticeUuid).toMatch(/^so_/);

      // Start the actual registry-owned 5s interval only after the initial
      // failure, so the assertions distinguish recovery from a second manual
      // coordinator invocation.
      setActiveSessionsRegistry(new Map([[activeSessionKey(fixture.ds), fixture.ds]]));
      await vi.advanceTimersByTimeAsync(25_000);
      await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledTimes(2));
      expect(substituteOwnerMocks.send).toHaveBeenCalledTimes(1);
      expect(sessionReply.mock.calls[1][5]).toMatchObject({
        uuid: firstNoticeUuid, responseKind: 'auxiliary', sourceSessionId: fixture.ds.session.sessionId,
        replyTarget: fixture.target,
      });
      expect(sessionReply.mock.calls[1][1]).not.toContain('final answer');
      expect(fixture.journal.read(fixture.record.id)?.state).toBe('settled');
    } finally {
      setActiveSessionsRegistry(undefined);
      fixture.journal.close();
    }
  });

  it.each(['direct', 'cold'])('reconciles deferred owner failure after %s recovery despite a write failure', async mode => {
    const reply = vi.fn().mockResolvedValue('om_notice');
    const { ds, journal, record } = durableOwnerFixture('chat', reply, true);
    const finish = vi.spyOn(OutputDeliveryJournal.prototype, 'finishImDeliveryTerminal')
      .mockImplementationOnce(() => { throw new Error('interrupted terminal write'); });
    try {
      const { sessionId, turnId } = record.output;
      journal.rememberImDeliveryTerminal({ sessionId, turnId, senderOpenId: 'ou_sender', chatId: ds.chatId });
      const lease = journal.newOwner();
      expect(journal.claim(record.id, lease)).toBe(true);
      journal.recordOwnerSendFailure(record.id, lease, 'owner_not_authorized');
      journal.block(record.id, lease, 'notice_retry');
      await vi.advanceTimersByTimeAsync(25_000);
      if (mode === 'cold') ds.worker = null;
      else __testOnly_setupWorkerHandlers(ds, ds.worker as any);
      setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
      await __testOnly_pumpFinalOutputHandoffs();
      await vi.waitFor(() => expect(finish).toHaveBeenCalledOnce());
      expect(journal.pendingImDeliveryTerminals(sessionId, turnId)).toHaveLength(1);
      // The live feature is off. Only retry the frozen terminal, never the notice.
      await vi.advanceTimersByTimeAsync(25_000);
      expect(reply).toHaveBeenCalledOnce();
      expect(substituteOwnerMocks.send).not.toHaveBeenCalled();
      expect(journal.read(record.id)?.state).toBe('settled');
      await vi.waitFor(() => expect(journal.pendingImDeliveryTerminals(sessionId, turnId)).toHaveLength(0));
    } finally { finish.mockRestore(); setActiveSessionsRegistry(undefined); journal.close(); }
  });

  it('recovers only the auxiliary notice after a workerless restart without producer evidence', async () => {
    const reply = vi.fn().mockRejectedValueOnce(new Error('temporarily offline')).mockResolvedValue('om_notice');
    const { ds, journal, record, target } = durableOwnerFixture('chat', reply);
    ds.worker = null;
    try {
      const lease = journal.newOwner();
      expect(journal.claim(record.id, lease)).toBe(true);
      journal.recordOwnerSendFailure(record.id, lease, 'owner_not_authorized');
      setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
      await vi.advanceTimersByTimeAsync(55_000);
      expect(reply).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(40_000);
      expect(reply).toHaveBeenCalledTimes(2);
      expect(reply.mock.calls[1][5]).toMatchObject({
        responseKind: 'auxiliary', replyTarget: target, uuid: reply.mock.calls[0][5].uuid,
      });
      expect(reply.mock.calls[1][1]).not.toContain('final answer');
      expect(substituteOwnerMocks.send).not.toHaveBeenCalled();
      expect(journal.read(record.id)?.state).toBe('settled');
    } finally { setActiveSessionsRegistry(undefined); journal.close(); }
  });

  it.each(['initial', 'recovery', 'cold'] as const)(
    'durable owner failure: a withdrawn notice settles without pinning the native FIFO (%s)', async stage => {
      const ds = makeDs();
      ds.adoptedFrom = undefined;
      ds.scope = 'thread';
      ds.session.cliId = 'codex-app';
      ds.session.substituteOwnerSession = true;
      ds.session.replyTargets = {
        twin: { updatedAt: new Date().toISOString(), substituteOwnerDelivery: true, substituteOwnerPolicy: { personal: true } },
      };
      ds.session.codexAppDispatchLedger = [
        { dispatchId: 'dispatch-twin', turnId: 'twin', state: 'prepared', content: 'A',
          replyTarget: { mode: 'thread', rootMessageId: 'om_root' } },
        { dispatchId: 'dispatch-b', turnId: 'turn-b', state: 'accepted', content: 'B' },
      ];
      ds.initConfig = { ...ds.initConfig, finalOutputHandoff: { version: 2, token: 'owner-withdrawn' } };
      const sessionReply = vi.fn().mockRejectedValue(new MessageWithdrawnError('om_root'));
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => config.session.dataDir, getActiveCount: () => 1, closeSession: vi.fn() });
      substituteOwnerMocks.send.mockRejectedValue(new substituteOwnerMocks.SubstituteOwnerSendError('owner_not_authorized'));
      const worker = ds.worker as any;
      __testOnly_setupWorkerHandlers(ds, worker);
      const output = {
        ...finalOutputMsg(), sessionId: ds.session.sessionId, turnId: 'twin',
        codexAppSettlement: { requestId: `withdrawn-${stage}`, generation: 'generation-1', seq: 1, dispatchId: 'dispatch-twin' },
      };
      const snapshot = outputSnapshot(ds.larkAppId, output);
      const journal = outputDeliveryJournal(config.session.dataDir, ds.larkAppId);
      try {
        setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
        if (stage === 'initial') {
          worker.emit('message', { ...output, handoff: {
            version: 2, token: 'owner-withdrawn', id: snapshot.id, fingerprint: snapshot.fingerprint,
          } });
          await vi.advanceTimersByTimeAsync(35_000);
        } else {
          const record = journal.accept(snapshot, {
            kind: 'im', context: { target: { mode: 'thread', rootMessageId: 'om_root' } } as any,
            chatId: ds.chatId, chatType: 'group',
          });
          const oldOwner = journal.newOwner();
          expect(journal.claim(record.id, oldOwner)).toBe(true);
          expect(journal.recordOwnerSendFailure(record.id, oldOwner, 'owner_not_authorized')).toBe(true);
          if (stage === 'cold') ds.worker = null;
          await vi.advanceTimersByTimeAsync(61_000);
          if (stage === 'cold') {
            await vi.advanceTimersByTimeAsync(20_000);
            expect(sessionReply).toHaveBeenCalledOnce();
            expect(journal.read(record.id)?.state).not.toBe('settled');
            expect(ds.session.codexAppDispatchLedger?.[0]?.turnId).toBe('twin');
            ds.worker = worker;
            await vi.advanceTimersByTimeAsync(10_000);
          }
        }
        await vi.waitFor(() => expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({
          type: 'codex_app_dispatch_persisted', requestId: `withdrawn-${stage}`, ok: true,
        })));
        expect(ds.session.codexAppDispatchLedger?.[0]?.turnId).toBe('turn-b');
        expect(ds.agentAttention).toMatchObject({ kind: 'blocked' });
        expect(sessionReply).toHaveBeenCalledOnce();
        expect(substituteOwnerMocks.send).toHaveBeenCalledTimes(stage === 'initial' ? 1 : 0);
        expect(journal.settled(ds.session.sessionId, 'twin')[0]).toMatchObject({
          ownerSendFailure: 'owner_not_authorized', receipt: { status: 'suppressed' },
        });
        await vi.advanceTimersByTimeAsync(15_000);
        expect(sessionReply).toHaveBeenCalledOnce();
        expect(ds.session.codexAppDispatchLedger?.[0]?.turnId).toBe('turn-b');
      } finally { setActiveSessionsRegistry(undefined); }
    },
  );

  it('surfaces owner-bridge failure as an explicit auxiliary Bot notice without delivering the answer as a Bot final', async () => {
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.scope = 'chat';
    ds.session.scope = 'chat';
    ds.session.larkAppId = 'app_test';
    ds.session.replyTargets = {
      'turn-1': { rootMessageId: 'om_root', substitute: true, substituteOwnerDelivery: true, updatedAt: new Date().toISOString() },
    };
    vi.mocked(getBot).mockReturnValue({
      config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code', substituteMode: { replyAsOwner: true } },
      resolvedAllowedUsers: [], botOpenId: 'ou_bot', botName: 'TestBot',
    } as any);
    substituteOwnerMocks.send.mockRejectedValue(new substituteOwnerMocks.SubstituteOwnerSendError('bridge_not_ready'));
    const sessionReply = vi.fn(async () => 'om_owner_failure_notice');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const complete = vi.fn();
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
    // Start at the last attempt: retry scheduling is covered extensively above;
    // this case isolates the terminal degradation contract.
    deliver(ds, finalOutputMsg(), 'tag', 2, complete);
    await vi.runAllTimersAsync();
    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(sessionReply.mock.calls[0][1]).toContain('bridge_not_ready');
    expect(sessionReply.mock.calls[0][5]).toMatchObject({ responseKind: 'auxiliary' });
    expect(sessionReply.mock.calls[0][1]).not.toContain('final answer');
    expect(complete).toHaveBeenCalledWith(false);
  });

  it.each(['delivery_uncertain', 'not_enabled', 'owner_not_authorized', 'transport_changed', 'lark_send_rejected', 'lark_send_http_400'])(
    'stops %s after one failure notice without empty outer retries', async code => {
      const ds = makeDs();
      ds.adoptedFrom = undefined;
      ds.scope = 'chat';
      ds.session.scope = 'chat';
      ds.session.larkAppId = 'app_test';
      ds.session.replyTargets = {
        'turn-1': { rootMessageId: 'om_root', substitute: true, substituteOwnerDelivery: true, updatedAt: new Date().toISOString() },
      };
      vi.mocked(getBot).mockReturnValue({
        config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code', substituteMode: { replyAsOwner: true } },
        resolvedAllowedUsers: [], botOpenId: 'ou_bot', botName: 'TestBot',
      } as any);
      substituteOwnerMocks.send.mockRejectedValue(new substituteOwnerMocks.SubstituteOwnerSendError(code));
      const sessionReply = vi.fn(async () => 'om_owner_failure_notice');
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const complete = vi.fn();
      const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
      deliver(ds, finalOutputMsg(), 'tag', 0, complete);
      await vi.advanceTimersByTimeAsync(40_000);
      expect(substituteOwnerMocks.send).toHaveBeenCalledOnce();
      expect(sessionReply).toHaveBeenCalledOnce();
      expect(sessionReply.mock.calls[0][1]).toContain(code);
      expect(sessionReply.mock.calls[0][5]).toMatchObject({ responseKind: 'auxiliary' });
      expect(complete).toHaveBeenCalledWith(false);
    },
  );

  it.each(['lark_send_network', 'lark_send_http_503'])('stops after the third real %s failure without another empty attempt', async code => {
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.scope = 'chat';
    ds.session.scope = 'chat';
    ds.session.larkAppId = 'app_test';
    ds.session.replyTargets = {
      'turn-1': { rootMessageId: 'om_root', substitute: true, substituteOwnerDelivery: true, updatedAt: new Date().toISOString() },
    };
    vi.mocked(getBot).mockReturnValue({
      config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code', substituteMode: { replyAsOwner: true } },
      resolvedAllowedUsers: [], botOpenId: 'ou_bot', botName: 'TestBot',
    } as any);
    substituteOwnerMocks.send.mockRejectedValue(new substituteOwnerMocks.SubstituteOwnerSendError(code));
    const sessionReply = vi.fn(async () => 'om_owner_failure_notice');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const complete = vi.fn();
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
    deliver(ds, finalOutputMsg(), 'tag', 0, complete);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(substituteOwnerMocks.send).toHaveBeenCalledTimes(3);
    expect(sessionReply).toHaveBeenCalledOnce();
    expect(sessionReply.mock.calls[0][1]).toContain(code);
    expect(sessionReply.mock.calls[0][5]).toMatchObject({ responseKind: 'auxiliary' });
    expect(complete).toHaveBeenCalledWith(false);
  });

  it.each(['lark_send_http_408', 'lark_send_transient_230049'])(
    'retries the outer loop after transient %s and succeeds with the same request identity', async code => {
      const ds = makeDs();
      ds.adoptedFrom = undefined;
      ds.scope = 'chat';
      ds.session.scope = 'chat';
      ds.session.larkAppId = 'app_test';
      ds.session.replyTargets = {
        'turn-1': { rootMessageId: 'om_root', substitute: true, substituteOwnerDelivery: true, updatedAt: new Date().toISOString() },
      };
      vi.mocked(getBot).mockReturnValue({
        config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code', substituteMode: { replyAsOwner: true } },
        resolvedAllowedUsers: [], botOpenId: 'ou_bot', botName: 'TestBot',
      } as any);
      substituteOwnerMocks.send
        .mockRejectedValueOnce(new substituteOwnerMocks.SubstituteOwnerSendError(code))
        .mockResolvedValue({ messageId: 'om_owner', pluginId: 'generic_bridge' });
      const sessionReply = vi.fn(async () => 'om_owner_failure_notice');
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const complete = vi.fn();
      const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
      deliver(ds, finalOutputMsg(), 'tag', 0, complete);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(5000);
      await vi.waitFor(() => expect(complete).toHaveBeenCalledWith(true, 'om_owner'));
      expect(substituteOwnerMocks.send).toHaveBeenCalledTimes(2);
      expect(substituteOwnerMocks.send.mock.calls[1][0].clientRequestId)
        .toBe(substituteOwnerMocks.send.mock.calls[0][0].clientRequestId);
      expect(sessionReply).not.toHaveBeenCalled();
    },
  );

  it('fails closed when an owner session has lost the exact turn policy', async () => {
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.scope = 'chat';
    ds.session.scope = 'chat';
    ds.session.larkAppId = 'app_test';
    ds.session.substituteOwnerSession = true;
    ds.session.replyTargets = {};
    const sessionReply = vi.fn(async () => 'om_policy_notice');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const complete = vi.fn();
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
    deliver(ds, finalOutputMsg(), 'tag', 2, complete);
    await vi.runAllTimersAsync();
    expect(substituteOwnerMocks.send).not.toHaveBeenCalled();
    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(sessionReply.mock.calls[0][1]).toContain('turn_policy_unavailable');
    expect(sessionReply.mock.calls[0][1]).not.toContain('final answer');
    expect(sessionReply.mock.calls[0][5]).toMatchObject({ responseKind: 'auxiliary' });
    expect(complete).toHaveBeenCalledWith(false);
  });

  it.each(['final', 'failure', 'live failure'])('persists a private %s before acknowledging worker delivery', async outcome => {
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.session.larkAppId = 'app_test';
    ds.session.sessionId = 'sid-duty-restart';
    const io: GuidanceIo = {
      context: async () => ({ question: 'question' }), conversation: async () => [],
      generate: async () => ({ answer: '', draft: '', waiting: true }), publish: vi.fn(),
    };
    const call = (input: object) => privateGuidance(config.session.dataDir, ds.session, input, io);
    const opened = await call({ op: 'open' });
    await call({ op: 'append', revision: opened.revision, text: 'long task' });
    const running = await call({ op: 'open' });
    const turn = running.turns[0]!;
    expect(turn.state).toBe('running');
    const id = turn.dispatchTurnId!;
    if (outcome === 'live failure') {
      ds.pendingWaitPromises = new Map([[id, { resolve: vi.fn(), reject: () => {
        if (!recordLateGuidanceFailure(config.session.dataDir, ds.session, id)) throw new Error('missing private record');
      } }]]);
    } else {
      ds.pendingWaitPromises = undefined; // Restart drops the in-memory waiter.
    }
    const sessionReply = vi.fn(async () => 'om_should_not_send');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const complete = vi.fn();
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
    const msg = { ...finalOutputMsg(), turnId: id, content: 'late after restart', turnFailed: outcome !== 'final' };
    const folder = join(config.session.dataDir, 'duty-sessions');
    renameSync(folder, folder + '-offline');
    deliver(ds, msg, 'tag', 0, complete);
    expect(complete).toHaveBeenLastCalledWith(false);
    if (outcome === 'live failure') expect(ds.pendingWaitPromises?.has(id)).toBe(true);
    renameSync(folder + '-offline', folder);
    deliver(ds, msg, 'tag', 0, complete);
    expect(complete).toHaveBeenLastCalledWith(true);
    expect(sessionReply).not.toHaveBeenCalled();
    const saved = (await call({ op: 'open' })).turns[0];
    expect(saved).toMatchObject(outcome === 'final' ? { answer: msg.content, answeredAt: expect.any(Number) }
      : { state: 'failed', answer: '', answeredAt: expect.any(Number) });
  });

  it('keeps a live private success waiter retryable when the record write fails', async () => {
    // The background-history waiter installs a retained sink whose resolve
    // persists the guidance record. A failed durable write must surface as
    // onComplete(false) (never escape the delivery contract) and keep the
    // exact waiter so a redelivered final can persist the body.
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.session.larkAppId = 'app_test';
    ds.session.sessionId = 'sid-duty-live-success-write';
    const io: GuidanceIo = {
      context: async () => ({ question: 'question' }), conversation: async () => [],
      generate: async () => ({ answer: '', draft: '', waiting: true }), publish: vi.fn(),
    };
    const call = (input: object) => privateGuidance(config.session.dataDir, ds.session, input, io);
    const opened = await call({ op: 'open' });
    await call({ op: 'append', revision: opened.revision, text: 'long task' });
    const turn = (await call({ op: 'open' })).turns[0]!;
    const id = turn.dispatchTurnId!;
    ds.pendingWaitPromises = new Map([[id, {
      resolve: (text: string) => {
        if (!recordLateGuidanceFinal(config.session.dataDir, ds.session, id, text)) {
          throw new Error('missing private record');
        }
        ds.pendingWaitPromises?.delete(id); // retained sink's drop()
      },
      reject: vi.fn(),
    }]]);
    initWorkerPool({ sessionReply: vi.fn(async () => 'om_noop'), getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const complete = vi.fn();
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
    const msg = { ...finalOutputMsg(), turnId: id, content: 'live answer' };
    const folder = join(config.session.dataDir, 'duty-sessions');
    renameSync(folder, folder + '-offline');
    expect(() => deliver(ds, msg, 'tag', 0, complete)).not.toThrow();
    expect(complete).toHaveBeenLastCalledWith(false);
    expect(ds.pendingWaitPromises?.has(id)).toBe(true);
    renameSync(folder + '-offline', folder);
    deliver(ds, msg, 'tag', 0, complete);
    expect(complete).toHaveBeenLastCalledWith(true);
    expect((await call({ op: 'open' })).turns[0]).toMatchObject({ answer: 'live answer' });
  });

  it.each(['native', 'handoff'] as const)('restores a private answer without a live waiter through %s', async transport => {
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.session.larkAppId = ds.larkAppId;
    ds.session.sessionId = `sid-duty-${transport}`;
    const io: GuidanceIo = {
      context: async () => ({ question: 'question' }), conversation: async () => [],
      generate: async () => ({ answer: '', draft: '', waiting: true }), publish: vi.fn(),
    };
    const call = (input: object) => privateGuidance(config.session.dataDir, ds.session, input, io);
    const opened = await call({ op: 'open' });
    const queued = await call({ op: 'append', revision: opened.revision, text: 'queued private input' });
    const turnId = queued.turns[0]!.dispatchTurnId!;
    const sessionReply = vi.fn(async () => 'om_should_not_send');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const base = { ...finalOutputMsg(), sessionId: ds.session.sessionId, turnId, content: 'recovered answer' };
    if (transport === 'native') {
      ds.session.cliId = 'codex-app';
      ds.session.codexAppDispatchLedger = [{ dispatchId: 'private-dispatch', turnId, state: 'prepared',
        content: '', deliverySink: 'http_wait' }];
      __testOnly_setupWorkerHandlers(ds, ds.worker!);
      await ds.worker!.listeners('message')[0]({
        ...base, codexAppSettlement: { requestId: 'private-settle', generation: 'private-generation', seq: 1,
          dispatchId: 'private-dispatch' },
      });
      expect(ds.worker!.send).toHaveBeenCalledWith(expect.objectContaining({
        type: 'codex_app_dispatch_persisted', requestId: 'private-settle', ok: true,
      }));
    } else {
      ds.initConfig = { ...ds.initConfig, finalOutputHandoff: { version: 2, token: 'private-handoff' } };
      __testOnly_setupWorkerHandlers(ds, ds.worker!);
      const snapshot = outputSnapshot(ds.larkAppId, base);
      await ds.worker!.listeners('message')[0]({
        ...base, handoff: { version: 2, token: 'private-handoff', id: snapshot.id, fingerprint: snapshot.fingerprint },
      });
      expect(outputDeliveryJournal(config.session.dataDir, ds.larkAppId).read(snapshot.id)?.state).toBe('settled');
    }
    expect((await call({ op: 'open' })).turns[0]).toMatchObject({ answer: base.content });
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it.each([3_000_000, 8_000_000])('delivers a %i-byte MiniMax final as one Markdown file after a transient send failure', async size => {
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.session.cliId = 'minimax';
    getBot('app_test').config.cliId = 'minimax';
    let firstSend!: () => void;
    const attempted = new Promise<void>(resolve => { firstSend = resolve; });
    const sessionReply = vi.fn().mockImplementationOnce(async () => {
      firstSend();
      throw new Error('temporary send failure');
    }).mockResolvedValue('om_file');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const msg = { ...finalOutputMsg(), content: size === 3_000_000
      ? 'a'.repeat(size - 21) + ' https://example.org/' : '甲\0'.repeat(size / 4) };
    const complete = vi.fn();
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
    deliver(ds, msg, 'tag', 0, complete);
    await vi.advanceTimersByTimeAsync(0);
    await attempted;
    await vi.advanceTimersByTimeAsync(0);
    expect(complete).not.toHaveBeenCalled();
    expect(ds.lastBridgeEmittedUuid).toBeUndefined();
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(() => expect(complete).toHaveBeenCalledExactlyOnceWith(true, 'om_file'));
    expect(uploadReplyFile).toHaveBeenCalledTimes(1);
    const [app, file] = uploadReplyFile.mock.calls[0];
    expect([app, file.name, file.bytes.length]).toEqual(['app_test', 'reply.md', size]);
    expect(file.bytes.equals(Buffer.from(msg.content))).toBe(true);
    expect(sessionReply).toHaveBeenCalledTimes(2);
    for (const call of sessionReply.mock.calls) {
      expect(JSON.parse(call[1])).toEqual({ file_key: 'file_reply' });
      expect(call[2]).toBe('file');
      expect(call[5].uuid).toBe(sessionReply.mock.calls[0][5].uuid);
    }
    expect(ds.lastBridgeEmittedUuid).toBe(SCOPED_DEDUPE_KEY);
  });

  it('reports failed MiniMax attachment publication after upload retries are exhausted', async () => {
    const ds = makeDs(); ds.adoptedFrom = undefined; ds.session.cliId = 'minimax';
    getBot('app_test').config.cliId = 'minimax';
    let firstUpload!: () => void;
    const attempted = new Promise<void>(resolve => { firstUpload = resolve; });
    uploadReplyFile.mockImplementation(async () => {
      firstUpload();
      throw new Error('upload unavailable');
    });
    const sessionReply = vi.fn(); const complete = vi.fn();
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
    deliver(ds, { ...finalOutputMsg(), content: '文'.repeat(1_000_000) }, 'tag', 0, complete);
    await vi.advanceTimersByTimeAsync(0);
    await attempted;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(uploadReplyFile).toHaveBeenCalledTimes(3);
    expect(ds.agentAttention).toMatchObject({ kind: 'blocked', reason: 'MiniMax reply.md delivery failed' });
    expect(sessionReply).not.toHaveBeenCalled();
    expect(complete).toHaveBeenCalledExactlyOnceWith(false);
    expect(ds.lastBridgeEmittedUuid).toBeUndefined();
  });

  it('binds the effort menu to the delivered final even before the Codex App dispatch settles', async () => {
    const sessionReply = vi.fn(async (_anchor: string, _card: string) => 'om_reply');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => config.session.dataDir, getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.session.cliId = 'codex-app';
    ds.activeModel = 'gpt-6.3-astra';
    ds.activeReasoningEffort = 'medium';
    ds.session.codexAppDispatchLedger = [{ turnId: 'om_request' } as any];
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
    deliver(ds, { ...finalOutputMsg(), turnId: 'om_request' }, 'tag', 0);
    await vi.advanceTimersByTimeAsync(0);
    expect(sessionReply).toHaveBeenCalledOnce();
    expect(ds.replyEffortTarget).toMatchObject({ messageId: 'om_reply', nonce: expect.any(String) });
    expect(sessionReply.mock.calls[0][1]).toContain(ds.replyEffortTarget!.nonce);
  });

  it('keeps signed recovered timing beside the footer selector only for the matching dispatch', async () => {
    getBot('app_test').config.showReplyTiming = true;
    const sessionReply = vi.fn(async (_anchor: string, _card: string) => 'om_reply');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => config.session.dataDir, getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.session.cliId = 'codex-app';
    ds.activeModel = 'gpt-6.3-astra';
    ds.activeReasoningEffort = 'medium';
    const turnId = 'om_request';
    ds.session.codexAppDispatchLedger = [{ turnId, state: 'prepared', dispatchId: 'exact', enqueuedAt: 1000, content: 'q' }];
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
    for (const dispatchId of ['exact', 'different']) {
      deliver(ds, { ...finalOutputMsg(), turnId, executionStartedAtMs: 4900,
        codexAppSettlement: { requestId: 'req', generation: 'gen', seq: 1, dispatchId, completedAtMs: 139300 } }, 'tag', 0);
      await vi.advanceTimersByTimeAsync(10);
    }
    const card = sessionReply.mock.calls[0][1];
    expect(card).toContain('reply_effort_nonce');
    expect(card).toContain('等待 3.9 秒');
    expect(card).toContain('执行耗时 2 分 14.4 秒');
    expect(sessionReply.mock.calls[1][1]).not.toContain('执行耗时');
    expect(sessionReply.mock.calls[1][1]).not.toContain('等待 3.9 秒');
  });

  it('keeps the posted effort nonce stable when an ambiguous delivery retry recovers the same message', async () => {
    const posted: string[] = [];
    const sessionReply = vi.fn()
      .mockImplementationOnce(async (_anchor: string, card: string) => { posted.push(card); throw new Error('response lost after post'); })
      .mockImplementationOnce(async (_anchor: string, card: string) => { posted.push(card); return 'om_same'; });
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => config.session.dataDir, getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.session.cliId = 'codex-app';
    ds.activeModel = 'gpt-6.3-astra';
    ds.activeReasoningEffort = 'medium';
    ds.session.codexAppDispatchLedger = [{ turnId: 'om_request' } as any];
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
    deliver(ds, { ...finalOutputMsg(), turnId: 'om_request' }, 'tag', 0);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(posted).toHaveLength(2);
    const nonce = (card: string) => /"reply_effort_nonce":"([^"]+)"/.exec(card)?.[1];
    expect(nonce(posted[0])).toEqual(expect.any(String));
    expect(nonce(posted[1])).toBe(nonce(posted[0]));
    expect(ds.replyEffortTarget).toMatchObject({ messageId: 'om_same', nonce: nonce(posted[0]) });
  });

  it('does not let an older reply card overwrite the target after a newer card completes first', async () => {
    vi.useRealTimers();
    const delivery = () => ({
      card: deferred<string>(),
      reply: deferred<string>(),
      complete: deferred<[boolean, string | undefined]>(),
    });
    const older = delivery();
    const newer = delivery();
    const sessionReply = vi.fn((_anchor: string, card: string) => {
      const pending = card.includes('old answer') ? older : newer;
      pending.card.resolve(card);
      return pending.reply.promise;
    });
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => config.session.dataDir, getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.session.cliId = 'antigravity';
    Object.assign(getBot('app_test').config, { cliId: 'antigravity', model: 'gemini-4-neon' });
    ds.activeModel = 'gemini-4-neon';
    ds.activeReasoningEffort = 'medium';
    ds.workerReady = true;
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
    try {
      deliver(ds, { ...finalOutputMsg(), turnId: 'om_old', lastUuid: 'uuid-old', content: 'old answer' }, 'tag', 0,
        (ok, id) => older.complete.resolve([ok, id]));
      expect(await older.card.promise).toContain('reply_effort_nonce');
      deliver(ds, { ...finalOutputMsg(), turnId: 'om_new', lastUuid: 'uuid-new', content: 'new answer' }, 'tag', 0,
        (ok, id) => newer.complete.resolve([ok, id]));
      expect(await newer.card.promise).toContain('reply_effort_nonce');
      expect(sessionReply).toHaveBeenCalledTimes(2);

      newer.reply.resolve('om_new');
      expect(await newer.complete.promise).toEqual([true, 'om_new']);
      expect(ds.replyEffortTarget?.messageId).toBe('om_new');
      older.reply.resolve('om_old');
      expect(await older.complete.promise).toEqual([true, 'om_old']);
      expect(ds.replyEffortTarget).toMatchObject({ messageId: 'om_new' });
    } finally {
      older.reply.resolve('om_old');
      newer.reply.resolve('om_new');
    }
  });

  it.each(['provider', 'prepare'] as const)('preserves the first delivery sequence across a LinkRef %s retry', async retryKind => {
    const oldAttempts: Array<{ card: string; resolve: (id: string) => void; reject: (error: Error) => void }> = [];
    let resolveNew!: (id: string) => void;
    const sessionReply = vi.fn((_anchor: string, card: string) => new Promise<string>((resolve, reject) => {
      if (card.includes('new answer')) resolveNew = resolve;
      else oldAttempts.push({ card, resolve, reject });
    }));
    let prepareCalls = 0;
    linkRefRuntime.current = {
      prepareFinalDraft: vi.fn(() => {
        if (retryKind === 'prepare' && prepareCalls++ === 0) throw new Error('transient LinkRef prepare failure');
        return { content: 'expanded old answer', draftPending: false };
      }),
      clearPendingDraft: vi.fn(),
    };
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => config.session.dataDir, getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.session.cliId = 'antigravity';
    Object.assign(getBot('app_test').config, { cliId: 'antigravity', model: 'gemini-4-neon' });
    ds.activeModel = 'gemini-4-neon';
    ds.activeReasoningEffort = 'medium';
    ds.workerReady = true;
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
    const oldComplete = vi.fn();
    deliver(ds, { ...finalOutputMsg(), turnId: 'om_old', lastUuid: 'uuid-old', content: 'old answer', linkRefMode: 'enabled' }, 'tag', 0, oldComplete);
    await vi.advanceTimersByTimeAsync(0);
    deliver(ds, { ...finalOutputMsg(), turnId: 'om_new', lastUuid: 'uuid-new', content: 'new answer' }, 'tag', 0);
    await vi.advanceTimersByTimeAsync(0);
    expect(oldAttempts).toHaveLength(retryKind === 'provider' ? 1 : 0);
    resolveNew('om_new');
    await vi.waitFor(() => expect(ds.replyEffortTarget?.messageId).toBe('om_new'));
    if (retryKind === 'provider') oldAttempts[0].reject(new Error('response lost after LinkRef expansion'));
    await vi.advanceTimersByTimeAsync(20_000);
    await vi.waitFor(() => expect(oldAttempts).toHaveLength(retryKind === 'provider' ? 2 : 1));
    oldAttempts.at(-1)!.resolve('om_old');
    await vi.waitFor(() => expect(oldComplete).toHaveBeenCalled());
    expect(ds.replyEffortTarget).toMatchObject({ messageId: 'om_new' });
  });

  it('restores waiting time from the matching prepared ledger entry for a numbered dispatch', async () => {
    getBot('app_test').config.showReplyTiming = true;
    const sessionReply = vi.fn(async (_anchor: string, _card: string) => 'om_reply');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => config.session.dataDir, getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.session.cliId = 'codex-app';
    ds.activeModel = 'gpt-6.3-astra';
    ds.activeReasoningEffort = 'medium';
    ds.session.codexAppDispatchLedger = [{ turnId: 'om_request', state: 'prepared', dispatchId: 'exact', dispatchAttempt: 1, enqueuedAt: 1000, content: 'q' }];
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
    deliver(ds, { ...finalOutputMsg(), turnId: 'om_request', dispatchAttempt: 1, executionStartedAtMs: 4900,
      codexAppSettlement: { requestId: 'req', generation: 'gen', seq: 1, dispatchId: 'exact', completedAtMs: 139300 } }, 'tag', 0);
    await vi.advanceTimersByTimeAsync(10);
    expect(sessionReply.mock.calls[0][1]).toContain('等待 3.9 秒');
    expect(sessionReply.mock.calls[0][1]).toContain('执行耗时 2 分 14.4 秒');
  });

  it('expands LinkRefs before markdown card rendering and keeps the worker IPC immutable', async () => {
    const sessionReply = vi.fn(async (_anchor: string, _card: string) => 'om_reply');
    const clearPendingDraft = vi.fn();
    const fullUrl = 'https://auth.example.test/approve' + '?code=keep&state=ready';
    linkRefRuntime.current = {
      prepareFinalDraft: vi.fn(() => ({ content: `授权：${fullUrl}`, draftPending: true })),
      clearPendingDraft,
    };
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    const unresolved = '授权：{{botmux_link:lr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa}}';
    const msg = { ...finalOutputMsg(), content: unresolved, linkRefMode: 'enabled' as const };
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');

    const delivered = new Promise<boolean>(resolve => deliver(ds, msg, 'tag', 0, resolve));
    await vi.advanceTimersByTimeAsync(0);
    expect(await delivered).toBe(true);

    expect(sessionReply).toHaveBeenCalledOnce();
    expect(sessionReply.mock.calls[0][1]).toContain(fullUrl);
    expect(sessionReply.mock.calls[0][1]).not.toContain('{{botmux_link:');
    expect(clearPendingDraft).toHaveBeenCalledOnce();
    expect(msg.content).toBe(unresolved);
  });

  it.each(['bridge', 'local-turn', 'local-turn-headless'] as const)(
    'forwards %s screenshot replies without exposing a local path as an image key', async kind => {
      const sessionReply = vi.fn(async (_anchor: string, card: string) => {
        if (card.includes('![Preview](/tmp/preview.png)')) {
          throw new Error('card contains invalid image keys');
        }
        return 'om_reply';
      });
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs();
      ds.session.cliId = 'codex';
      if (kind === 'bridge') ds.adoptedFrom = undefined;
      const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
      deliver(ds, { ...finalOutputMsg(), kind, content: 'Ready.\n\n![Preview](/tmp/preview.png)', userText: 'Show preview' }, 'tag', 0);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(sessionReply).toHaveBeenCalledOnce();
      expect(sessionReply.mock.calls[0][1]).toContain('Ready.');
      expect(sessionReply.mock.calls[0][1]).toContain('[Image omitted]');
      expect(ds.lastBridgeEmittedUuid).toBe(SCOPED_DEDUPE_KEY);
    },
  );

  it.each((['bridge', 'local-turn', 'local-turn-headless'] as const).flatMap(kind =>
    (['minimax', 'traex', 'codex', 'claude-code', 'dsh'] as const).map(cliId => ({ kind, cliId }))))('repairs reply fences for $cliId $kind final delivery', async ({ kind, cliId }) => {
    const content = ['实际进程：```plain_text', '123 update', '└ 456 download', '```', '', '**请选择：**', '1. 保持下载', '2. 清理残留'].join('\n');
    const sessionReply = vi.fn(async (_anchor: string, _card: string) => 'om_reply');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    ds.session.cliId = cliId;
    if (kind === 'bridge') ds.adoptedFrom = undefined;
    const msg = { ...finalOutputMsg(), kind, content, userText: '查看进程状态' };
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
    deliver(ds, msg, 'tag', 0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sessionReply).toHaveBeenCalledOnce();
    const card = JSON.parse(sessionReply.mock.calls[0][1]);
    const markdown = card.body.elements.filter((e: any) => e.tag === 'markdown').map((e: any) => e.content).join('\n');
    const code = new MarkdownIt().parse(markdown, {}).find(token => token.type === 'fence')!;
    expect(code.content).toBe('123 update\n└ 456 download\n');
    expect(msg.content).toBe(content);
  });

  it('keeps valid Codex code and following prose unchanged', async () => {
    const content = ['实际进程：', '```plain_text', '123 update', '```', '', '**请选择：**', '1. 保持下载'].join('\n');
    const sessionReply = vi.fn(async (_anchor: string, _card: string) => 'om_reply');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs(); ds.session.cliId = 'codex'; ds.adoptedFrom = undefined;
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
    deliver(ds, { ...finalOutputMsg(), content }, 'tag', 0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sessionReply).toHaveBeenCalledOnce();
    const card = JSON.parse(sessionReply.mock.calls[0][1]);
    const markdown = card.body.elements.filter((e: any) => e.tag === 'markdown').map((e: any) => e.content).join('\n');
    const code = new MarkdownIt().parse(markdown, {}).find(token => token.type === 'fence')!;
    expect(code.content).toBe('123 update\n');
    expect(markdown).toContain('**请选择：**');
  });

  it('repairs reply display even when the frozen launch identity differs', async () => {
    const content = ['实际进程：```plain_text', '123 update', '```', '', '**请选择：**'].join('\n');
    const sessionReply = vi.fn(async (_anchor: string, _card: string) => 'om_reply');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs(); ds.session.cliId = 'minimax'; ds.adoptedFrom = undefined;
    ds.session.cliLaunchSnapshot = {
      version: 1, state: 'resolved', entryId: 'fixture', cliId: 'codex', cliRuntime: null,
      cliPathOverride: null, wrapperCli: null, model: null, reasoningEffort: null, launchShell: null, startupCommands: [],
    };
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
    deliver(ds, { ...finalOutputMsg(), content }, 'tag', 0);
    await vi.advanceTimersByTimeAsync(30_000);
    const card = JSON.parse(sessionReply.mock.calls[0][1]);
    const markdown = card.body.elements.filter((e: any) => e.tag === 'markdown').map((e: any) => e.content).join('\n');
    expect(new MarkdownIt().parse(markdown, {}).find(token => token.type === 'fence')!.content).toBe('123 update\n');
    expect(markdown).toContain('**请选择：**');
  });

  it.each(['journal', 'handoff', 'legacy-handoff'])('recovers a frozen Mermaid transport after interruption (%s)', async path => {
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
    const { buildCanonicalFinalReplyCard, fullWidthMermaidCard } = await import('../src/im/lark/md-card.js');
    const ds = makeDs(); ds.larkAppId = 'cli_test'; ds.scope = 'thread'; ds.adoptedFrom = undefined;
    getBot(ds.larkAppId).config.replyCardMode = 'legacy';
    const directory = config.session.dataDir;
    const target = { mode: 'thread' as const, rootMessageId: 'om_root' };
    // The current renderer no longer proposes a diagram. Only the recorded transport knows its key and layout.
    const message = { ...finalOutputMsg(), turnId: 'om_mermaid', sessionId: ds.session.sessionId };
    const limited = buildCanonicalFinalReplyCard({
      markdown: 'Original\n\n![Mermaid](img_v3_original)', mermaidWidths: new Map([['img_v3_original', 360]]),
    });
    const full = fullWidthMermaidCard(limited);
    const legacy = path === 'legacy-handoff';
    const posts: Array<{ content: string; uuid: string }> = [];
    const sessionReply = vi.fn(async (_anchor, content, _type, _appId, _turn, options) => {
      await options.beforeWrite?.();
      posts.push({ content, uuid: options.uuid });
      if (!legacy && posts.length === 1) throw new Error('ErrCode: 10002; img mode is not supported (code: 230099)');
      return 'om_recovered';
    });
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => directory, getActiveCount: () => 1, closeSession: vi.fn() });
    for (const first of legacy ? [false] : [true, false]) {
      let active = true;
      const owns = () => active;
      // Stop as soon as the rejection is classified, before logging or entering the next send.
      const state = first ? Object.defineProperty({ omitImages: false }, 'mermaidFullWidth', {
        set() { active = false; throw new Error('interrupted at downgrade'); },
      }) : { omitImages: false };
      const complete = vi.fn();
      if (path === 'journal') {
        const journal = new OutputDeliveryJournal(directory, ds.larkAppId);
        try {
          const record = journal.accept(outputSnapshot(ds.larkAppId, message), {
            kind: 'im', context: { target }, chatId: ds.chatId, chatType: ds.chatType,
          });
          const owner = journal.newOwner();
          expect(journal.claim(record.id, owner)).toBe(true);
          const control = { record, owns,
            freezeTransport: (key: string, proposed: any) => journal.freezeTransport(record.id, owner, key,
              first && key.endsWith(':images') ? { ...proposed, content: limited } : proposed),
            readTransport: (key: string) => journal.readTransport(record.id, key),
          };
          deliver(ds, message, 'test', 0, complete, owns, target, undefined, undefined, state, undefined, control as any);
          await vi.advanceTimersByTimeAsync(100);
          if (!first) await vi.waitFor(() => expect(complete).toHaveBeenCalledWith(true, 'om_recovered'));
          journal.block(record.id, owner, 'restart');
          vi.setSystemTime(Date.now() + 6_000);
        } finally { journal.close(); }
      } else {
        const store = new FinalOutputHandoffStore(directory, ds.larkAppId);
        try {
          const snapshot = finalOutputSnapshot(ds.larkAppId, message);
          if (first || legacy) store.accept(snapshot, target, 'ou_sender');
          const record = store.claim(snapshot.intentId)!;
          if (first || legacy) store.freezeTransport(record.intentId, record.claim!, {
            content: limited, msgType: 'interactive', providerUuid: 'frozen-uuid',
          });
          if (legacy) {
            const ledger = new TurnSendLedger(directory);
            try {
              await expect(ledger.execute({ larkAppId: ds.larkAppId, sessionId: message.sessionId, turnId: message.turnId },
                'final', JSON.stringify([target, 'interactive', limited]), async () => { throw new Error('lost ACK'); },
                { fenced: true, providerUuid: 'frozen-uuid' })).rejects.toThrow('lost ACK');
            } finally { ledger.close(); }
          }
          const context = { store, record, control: { owns, beforeEffect: vi.fn() }, suppressed: false };
          deliver(ds, message, 'test', 0, complete, owns, target, undefined, undefined, state, context as any);
          await vi.advanceTimersByTimeAsync(100);
          if (!first) await vi.waitFor(() => expect(complete).toHaveBeenCalledWith(true, 'om_recovered'));
          store.release(record.intentId, record.claim!, Date.now());
        } finally { store.close(); }
      }
      if (first) {
        expect(posts).toHaveLength(1);
        expect(active).toBe(false);
      }
    }
    const uuid = path === 'journal' ? posts[0].uuid : 'frozen-uuid';
    expect(uuid).toBeTruthy();
    expect(posts).toEqual(legacy ? [{ content: limited, uuid }] : [{ content: limited, uuid }, { content: full, uuid }]);
  });

  it.each(['bridge', 'local-turn', 'local-turn-headless', 'durable'] as const)('delivers %s diagrams at full width before plain text', async kind => {
    if (process.platform !== 'linux') return;
    const { renderReplyMermaid } = await import('../src/im/lark/reply-mermaid.js');
    const content = '~~~mermaid\ngraph LR\nA["/home/demo/private"] --> B\n~~~';
    const ds = makeDs();
    ds.session.cliId = 'codex';
    const bot = getBot(ds.larkAppId);
    vi.mocked(getBot).mockReturnValue({ ...bot, config: { ...bot.config, replyCardMermaid: true } });
    const sanitized = sanitizeLocalAddressText(content, localAddressContextForBot(ds.larkAppId));
    expect(sanitized).not.toContain('/home/demo/private');
    await renderReplyMermaid(sanitized, {
      dataDir: config.session.dataDir, appId: ds.larkAppId, owns: () => true,
      render: async () => Buffer.from('89504e470d0a1a0a', 'hex'), upload: async () => 'img_v3_diagram',
    });
    const sessionReply = vi.fn(async (_anchor: string, _card: string) => 'om_reply');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => config.session.dataDir, getActiveCount: () => 1, closeSession: vi.fn() });
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
    sessionReply.mockRejectedValueOnce({ response: { status: 400, data: { code: 230099,
      msg: 'Failed to create card content, ext=ErrCode: 10002; ErrPath: ROOT -> body -> elements -> [5](tag: img); ErrMsg: img mode is not supported;' } } });
    if (kind === 'durable') {
      const { setDurableBridgeFinalOutputHandler } = await import('../src/core/worker-pool.js');
      const durable = vi.fn(async () => ({ kind: 'delivered' as const, messageId: 'om_durable' }));
      setDurableBridgeFinalOutputHandler(durable);
      deliver(ds, { ...finalOutputMsg(), kind: 'bridge', content }, 'tag', 0, undefined, () => true,
        { mode: 'thread', rootMessageId: 'om_root' });
      await vi.waitFor(() => expect(durable).toHaveBeenCalledOnce());
      expect(durable.mock.calls[0][0].content).toContain('![](img_v3_diagram)');
      expect(durable.mock.calls[0][0].content).not.toContain('bm_mermaid_');
      expect(sessionReply).not.toHaveBeenCalled();
      return;
    }
    const msg = { ...finalOutputMsg(), kind, content, userText: content };
    const transports = new Map<string, unknown>();
    const control = {
      record: { sink: { kind: 'im', context: { target: { mode: 'thread', rootMessageId: 'om_root' } } } },
      owns: () => true,
      freezeTransport: (key: string, proposed: unknown) => {
        if (!transports.has(key)) transports.set(key, proposed);
        return transports.get(key);
      },
      readTransport: (key: string) => transports.get(key),
    };
    const attempt = () => deliver(ds, msg, 'tag', 0, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, kind === 'bridge' ? control as any : undefined);
    attempt();
    await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledTimes(2));
    const [[firstTarget, first], [secondTarget, card]] = sessionReply.mock.calls;
    expect(firstTarget).toBe(secondTarget);
    expect(first).not.toContain('custom_width');
    expect(JSON.parse(first).body.elements).toContainEqual(expect.objectContaining({
      tag: 'column_set', columns: [expect.objectContaining({
        width: '360px', elements: [{ tag: 'markdown', content: '![](img_v3_diagram)' }],
      })],
    }));
    expect(card).not.toContain('bm_mermaid_');
    expect(JSON.parse(card).body.elements).toContainEqual({ tag: 'markdown', content: '![](img_v3_diagram)' });
    expect(card).not.toContain('/home/demo/private');
    expect(card.includes('graph LR')).toBe(kind === 'local-turn');
    if (kind === 'bridge') {
      expect([...transports.keys()]).toEqual([expect.stringMatching(/:images$/), expect.stringMatching(/:mermaid-full-width$/)]);
      attempt(); // Recover with fresh in-memory state and only the frozen transports.
      await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledTimes(3));
      expect(sessionReply.mock.calls[2][1]).toBe(card);
    }
    expect(msg.content).toBe(content);
    expect(uploadImageMock).not.toHaveBeenCalled();
  });

  it.each(['bridge', 'local-turn', 'local-turn-headless'] as const)('uploads an adopted session screenshot before delivering the %s card', async kind => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=', 'base64');
    const image = `${config.session.dataDir}/preview.png`;
    writeFileSync(image, png);
    const sessionReply = vi.fn(async (_anchor: string, _card: string) => 'om_reply');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => config.session.dataDir, getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    ds.workingDir = config.session.dataDir;
    ds.session.cliId = 'codex';
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
    deliver(ds, { ...finalOutputMsg(), kind, content: `Ready.\n\n![Preview](${image})` }, 'tag', 0);
    await vi.advanceTimersByTimeAsync(10);
    await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledOnce());
    expect(uploadImageMock).toHaveBeenCalledExactlyOnceWith('app_test', png);
    expect(sessionReply.mock.calls[0][1]).toContain('![Preview](img_v3_uploaded_preview)');
    expect(sessionReply.mock.calls[0][1]).not.toContain('[Image omitted]');
    expect(ds.lastBridgeEmittedUuid).toBe(SCOPED_DEDUPE_KEY);
  });

  it('uploads a Claude adopt preamble screenshot but never uploads paths from its quoted user text', async () => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=', 'base64');
    writeFileSync(`${config.session.dataDir}/preview.png`, png);
    writeFileSync(`${config.session.dataDir}/input.png`, png);
    const sessionReply = vi.fn(async (_anchor: string, _card: string) => 'om_reply');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => config.session.dataDir, getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    ds.workingDir = config.session.dataDir;
    if (!ds.worker) throw new Error('Missing fixture worker');
    __testOnly_setupWorkerHandlers(ds, ds.worker);
    ds.worker.emit('message', {
      type: 'adopt_preamble', turnId: 'turn-adopt',
      userText: 'Check ![Input](input.png)', assistantText: 'Ready. ![Preview](preview.png)',
    });
    await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledOnce());
    expect(uploadImageMock).toHaveBeenCalledExactlyOnceWith('app_test', png);
    expect(sessionReply.mock.calls[0][1]).toContain('![Preview](img_v3_uploaded_preview)');
    expect(sessionReply.mock.calls[0][1]).toContain('[Image omitted] [Input]');
  });

  describe.each(['claude-code', 'codex'] as const)('%s adopt_preamble footer controls', cliId => {
    it.each([
      { name: 'default enabled', preferences: {}, brand: true, model: true, usage: true, recipients: true },
      { name: 'master disabled with enabled blocks', preferences: { replyFooterEnabled: false, replyFooterBrand: true, replyFooterModel: true, replyFooterUsage: true, replyFooterRecipients: true }, brand: false, model: false, usage: false, recipients: false },
      { name: 'brand disabled', preferences: { replyFooterBrand: false }, brand: false, model: true, usage: true, recipients: true },
      { name: 'model disabled', preferences: { replyFooterModel: false }, brand: true, model: false, usage: true, recipients: true },
      { name: 'usage disabled', preferences: { replyFooterUsage: false }, brand: true, model: true, usage: false, recipients: true },
      { name: 'recipients disabled', preferences: { replyFooterRecipients: false }, brand: true, model: true, usage: true, recipients: false },
      { name: 'all available blocks disabled', preferences: { replyFooterBrand: false, replyFooterModel: false, replyFooterUsage: false, replyFooterRecipients: false, replyFooterContextSharing: false }, brand: false, model: false, usage: false, recipients: false },
    ])('respects $name without changing the quoted exchange', async scenario => {
      const bot = getBot('app_test');
      Object.assign(bot.config, scenario.preferences);
      vi.mocked(resolveBrandLabel).mockReturnValueOnce('adopt-footer-brand');
      const sessionReply = vi.fn(async (_anchor: string, _card: string) => 'om_reply');
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs();
      ds.session.cliId = cliId;
      ds.session.ownerOpenId = 'ou_adopt_owner';
      if (!ds.worker) throw new Error('Missing fixture worker');
      __testOnly_setupWorkerHandlers(ds, ds.worker);
      ds.activeModel = 'adopt-footer-model';
      ds.activeReasoningEffort = 'high';
      ds.worker.emit('message', {
        type: 'adopt_preamble', turnId: 'turn-adopt',
        userText: 'Previous user request', assistantText: 'Previous assistant answer',
      });
      await vi.advanceTimersByTimeAsync(10);
      expect(sessionReply).toHaveBeenCalledOnce();
      const card = JSON.parse(sessionReply.mock.calls[0][1]);
      const footer = card.body.elements.find((element: any) => element.element_id === 'botmux_reply_footer');
      const content = footer?.content ?? '';
      expect(content.includes('adopt-footer-brand')).toBe(scenario.brand);
      expect(content.includes('adopt-footer-model')).toBe(scenario.model);
      expect(content.includes('12%')).toBe(scenario.usage);
      expect(content.includes('<at id=ou_adopt_owner></at>')).toBe(scenario.recipients);
      const hasFooter = scenario.brand || scenario.model || scenario.usage || scenario.recipients;
      expect(Boolean(footer)).toBe(hasFooter);
      // The contextual body always separates the user and assistant with one divider.
      expect(card.body.elements.filter((element: any) => element.tag === 'hr')).toHaveLength(hasFooter ? 2 : 1);
      expect(sessionReply.mock.calls[0][1]).toContain('Previous user request');
      expect(sessionReply.mock.calls[0][1]).toContain('Previous assistant answer');
      // Rendering must preserve saved block choices when the master is off.
      expect(bot.config).toMatchObject(scenario.preferences);
    });
  });

  it.each(['codex-app', 'doubao'].flatMap(cliId => ['workspace', 'temporary'].map(location => ({ cliId, location }))))('uploads a local $cliId $location screenshot before replying', async ({ cliId, location }) => {
    const dir = mkdtempSync(join(location === 'workspace' ? config.session.dataDir : tmpdir(), 'codex-reply-image-'));
    try {
      const png = Buffer.from('89504e470d0a1a0a', 'hex');
      const path = join(dir, 'receipt.png');
      writeFileSync(path, png);
      const sessionReply = vi.fn(async (_anchor: string, _card: string) => 'om_reply');
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => config.session.dataDir, getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs();
      ds.adoptedFrom = undefined;
      ds.session.cliId = cliId;
      ds.workingDir = config.session.dataDir;
      const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
      deliver(ds, { ...finalOutputMsg(), content: `Submitted. ![Receipt](${path})` }, 'tag', 0);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(uploadImageMock).toHaveBeenCalledExactlyOnceWith('app_test', png);
      expect(sessionReply).toHaveBeenCalledOnce();
      expect(sessionReply.mock.calls[0][1]).toContain('![Receipt](img_v3_uploaded_preview)');
      expect(sessionReply.mock.calls[0][1]).not.toContain(path);
      expect(ds.lastBridgeEmittedUuid).toBe(SCOPED_DEDUPE_KEY);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(['legacy', 'unified'] as const)('delivers all twelve Doubao native gallery images with the %s reply card and reuses uploads after a transient send failure', async mode => {
    getBot('app_test').config.replyCardMode = mode;
    const dir = mkdtempSync(join(tmpdir(), 'doubao-gallery-'));
    try {
      const png = Buffer.from('89504e470d0a1a0a', 'hex');
      const paths = Array.from({ length: 12 }, (_, i) => join(dir, `shot-${i}) preview.png`));
      paths.forEach(path => writeFileSync(path, png));
      const body = [[0, 1, 2, 3], [4, 5], [6, 7, 8], [9, 10, 11]].map((indices, i) =>
        `Gallery ${i}\n\n<RichMediaCard>${JSON.stringify({ refs: indices.map(n => n % 2 ? pathToFileURL(paths[n]).href : paths[n]) })}</${i === 3 ? 'MediaCard' : 'RichMediaCard'}>`).join('\n\n');
      const prompt = 'Create comparison screenshots for all repository forms';
      writeFileSync(join(dir, 'assignment.md'), `## [${new Date().toISOString()}] 需求\n${prompt}\n`);
      const trajectory = join(dir, 'trajectory.jsonl');
      writeFileSync(trajectory, JSON.stringify({ role: 'assistant', content: body }) + '\n');
      const queue = new CodexBridgeQueue();
      queue.mark('om_doubao_gallery', prompt);
      queue.ingest(drainDoubaoTranscript(trajectory, 0).events);
      const [ready] = queue.drainEmittable();
      expect(ready?.finalText).toBe(body);
      const sessionReply = vi.fn(async (_anchor: string, _card: string) => 'om_gallery');
      let rejectFirst!: (reason: Error) => void;
      const firstReply = new Promise<string>((_resolve, reject) => { rejectFirst = reject; });
      sessionReply.mockImplementationOnce(() => firstReply);
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => config.session.dataDir, getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs();
      ds.adoptedFrom = undefined;
      ds.session.cliId = 'doubao';
      ds.workingDir = config.session.dataDir;
      const complete = vi.fn();
      const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
      deliver(ds, { ...finalOutputMsg(), turnId: ready!.turnId, kind: 'bridge', content: ready!.finalText! }, 'tag', 0, complete);
      await vi.advanceTimersByTimeAsync(10);
      await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledOnce());
      expect(uploadImageMock).toHaveBeenCalledTimes(12);
      paths.forEach(path => rmSync(path));
      await vi.advanceTimersByTimeAsync(30_000);
      // A send rejection can finish its async bookkeeping after the clock
      // advance. Exercise that ordering explicitly and keep driving retries
      // while waiting for completion, rather than assuming the timer exists.
      setTimeout(() => rejectFirst(new Error('temporary send failure')), 400);
      await vi.waitFor(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
        expect(complete).toHaveBeenCalledExactlyOnceWith(true, 'om_gallery');
      }, { timeout: 5_000 });
      expect(sessionReply).toHaveBeenCalledTimes(2);
      expect(uploadImageMock).toHaveBeenCalledTimes(12);
      const card = sessionReply.mock.calls[1][1];
      expect(card.match(/img_v3_uploaded_preview/g)).toHaveLength(12);
      expect(card).not.toContain('RichMediaCard');
      expect(card).not.toContain(dir);
      expect(card).toContain('Gallery 3');
      const { TurnReplyCardStore } = await import('../src/services/turn-reply-card.js');
      const record = new TurnReplyCardStore(config.session.dataDir).read({
        larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId: ready!.turnId,
      });
      if (mode === 'unified') expect(record).toMatchObject({ mode: 'unified', finalDelivered: true });
      else expect(record).toBeUndefined();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('shows Doubao tools in a standard card before the final and retains its final images', async () => {
    vi.useRealTimers();
    getBot('app_test').config.replyCardMode = 'unified';
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.session.cliId = 'doubao';
    ds.currentTurnId = 'om_doubao_visible_tools';
    ds.workingDir = config.session.dataDir;
    writeFileSync(`${config.session.dataDir}/preview.png`, Buffer.from('89504e470d0a1a0a', 'hex'));
    const sessionReply = vi.fn(async () => 'om_doubao_visible_card');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => config.session.dataDir, getActiveCount: () => 1, closeSession: vi.fn() });
    __testOnly_setupWorkerHandlers(ds, ds.worker!);
    const { TurnReplyCardStore } = await import('../src/services/turn-reply-card.js');
    const store = new TurnReplyCardStore(config.session.dataDir);
    const key = { larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId: ds.currentTurnId };
    ds.worker!.emit('message', { type: 'turn_input_committed', turnId: ds.currentTurnId });
    ds.worker!.emit('message', { type: 'thinking_update', sessionId: ds.session.sessionId, turnId: ds.currentTurnId,
      entries: [{ kind: 'tool_call', id: 'read', name: 'Read', args: '{"file_path":"README.md"}', subject: 'README.md' }] });
    await vi.waitFor(() => expect(store.read(key)).toMatchObject({ mode: 'unified', phase: 'working', messageId: 'om_doubao_visible_card' }), { timeout: 4000 });
    // The tool card is published by the 1200 ms debounce in queueTurnReplyTools.
    // Drive that flush through its test seam instead of racing the unref'd timer
    // inside a wall-clock waitFor: a stalled hosted runner can push the timer
    // past the 4 s budget even though the queued render itself is correct.
    const { flushTurnReplyTools } = await import('../src/core/turn-reply-card.js');
    await flushTurnReplyTools(ds, ds.currentTurnId);
    expect(store.read(key)?.lastCard).toContain('README.md');
    expect(store.read(key)?.finalDelivered).not.toBe(true);
    expect(getBotClient).not.toHaveBeenCalled();
    ds.worker!.emit('message', { ...finalOutputMsg(), sessionId: ds.session.sessionId, turnId: ds.currentTurnId,
      kind: 'bridge', content: 'DOUBAO visible final\n\n<RichMediaCard>{"refs":["preview.png"]}</RichMediaCard>' });
    await vi.waitFor(() => expect(store.read(key)?.finalDelivered).toBe(true), { timeout: 4000 });
    expect(store.read(key)?.lastCard).toContain('DOUBAO visible final');
    expect(store.read(key)?.lastCard).toContain('img_v3_uploaded_preview');
    expect(store.read(key)?.lastCard).not.toContain('RichMediaCard');
    expect(uploadImageMock).toHaveBeenCalledOnce();
    expect(sessionReply).toHaveBeenCalledOnce();
    expect(updateMessageMock.mock.calls.every(call => call[1] === 'om_doubao_visible_card')).toBe(true);
  });

  it.each(['non-adopted', 'sandbox', 'read-isolation', 'remote', 'api-only'].flatMap(mode =>
    (mode === 'non-adopted' ? ['claude-code'] : ['claude-code', 'codex-app', 'doubao']).map(cliId => ({ mode, cliId }))))(
    'does not add host image uploads to $mode $cliId sessions', async ({ mode, cliId }) => {
      writeFileSync(`${config.session.dataDir}/preview.png`, Buffer.from('89504e470d0a1a0a', 'hex'));
      const sessionReply = vi.fn(async (_anchor: string, _card: string) => 'om_reply');
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => config.session.dataDir, getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs();
      ds.workingDir = config.session.dataDir;
      ds.session.cliId = cliId;
      if (mode === 'non-adopted') ds.adoptedFrom = undefined;
      if (mode === 'sandbox') ds.session.sandbox = true;
      if (mode === 'remote') ds.session.backendType = 'remote-runner';
      const bot = getBot('app_test');
      if (mode === 'read-isolation') bot.config.readIsolation = true;
      if (mode === 'api-only') bot.config.apiOnly = true;
      vi.mocked(getBot).mockReturnValue(bot);
      const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
      deliver(ds, { ...finalOutputMsg(), content: 'Ready. ![Preview](preview.png)' }, 'tag', 0);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(uploadImageMock).not.toHaveBeenCalled();
      expect(sessionReply).toHaveBeenCalledOnce();
      expect(sessionReply.mock.calls[0][1]).toContain('Ready.');
    },
  );

  it('does not upload workspace images when the bot-level sandbox is the oncall string mode', async () => {
    // The explicit sandboxBoolValue(...) gate (not only the lexical home-link
    // mode) must reject the 'oncall' string configured at the bot level even
    // when the per-session sandbox boolean is left unset.
    writeFileSync(`${config.session.dataDir}/preview.png`, Buffer.from('89504e470d0a1a0a', 'hex'));
    const sessionReply = vi.fn(async (_anchor: string, _card: string) => 'om_reply');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => config.session.dataDir, getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    ds.workingDir = config.session.dataDir;
    ds.session.cliId = 'codex-app';
    ds.adoptedFrom = undefined;
    const bot = getBot('app_test');
    bot.config.sandbox = 'oncall';
    vi.mocked(getBot).mockReturnValue(bot);
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
    deliver(ds, { ...finalOutputMsg(), content: 'Ready. ![Preview](preview.png)' }, 'tag', 0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(uploadImageMock).not.toHaveBeenCalled();
  });

  it('never treats the system temp dir as an upload root for a non-codex-app adopted session', async () => {
    // allowTemporaryImages is codex-app-only: an adopted Claude Code session may
    // auto-upload workspace images, but a screenshot living under the system
    // temp dir (outside its workspace) must not be read by the host.
    const dir = mkdtempSync(join(tmpdir(), 'adopt-reply-image-'));
    try {
      const png = Buffer.from('89504e470d0a1a0a', 'hex');
      const path = join(dir, 'receipt.png');
      writeFileSync(path, png);
      const sessionReply = vi.fn(async (_anchor: string, _card: string) => 'om_reply');
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => config.session.dataDir, getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs();
      ds.workingDir = config.session.dataDir;
      ds.session.cliId = 'claude-code';
      const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
      deliver(ds, { ...finalOutputMsg(), content: `Submitted. ![Receipt](${path})` }, 'tag', 0);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(uploadImageMock).not.toHaveBeenCalled();
      expect(sessionReply.mock.calls[0][1]).not.toContain(path);
      expect(sessionReply.mock.calls[0][1]).toContain('Receipt');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reuses the uploaded key and UUID after a final-output send failure', async () => {
    writeFileSync(`${config.session.dataDir}/preview.png`, Buffer.from('89504e470d0a1a0a', 'hex'));
    const sessionReply = vi.fn().mockRejectedValueOnce(new Error('network error')).mockResolvedValue('om_reply');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => config.session.dataDir, getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    ds.workingDir = config.session.dataDir;
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
    deliver(ds, { ...finalOutputMsg(), content: 'Ready. ![Preview](preview.png)' }, 'tag', 0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(uploadImageMock).toHaveBeenCalledOnce();
    expect(sessionReply).toHaveBeenCalledTimes(2);
    expect(sessionReply.mock.calls[0][1]).toContain('img_v3_uploaded_preview');
    expect(sessionReply.mock.calls[1][1]).toBe(sessionReply.mock.calls[0][1]);
    expect(sessionReply.mock.calls[1][5].uuid).toBe(sessionReply.mock.calls[0][5].uuid);
  });

  it('retries a transient Lark failure for a DSH final without changing the reply', async () => {
    const sessionReply = vi.fn().mockRejectedValueOnce(new Error('network error')).mockResolvedValue('om_reply');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    ds.session.cliId = 'dsh';
    ds.adoptedFrom = undefined;
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');

    deliver(ds, { ...finalOutputMsg(), content: 'DSH completed' }, 'tag', 0);
    await vi.advanceTimersByTimeAsync(30_000);

    expect(sessionReply).toHaveBeenCalledTimes(2);
    expect(sessionReply.mock.calls[1][1]).toBe(sessionReply.mock.calls[0][1]);
    expect(ds.lastBridgeEmittedUuid).toBe(SCOPED_DEDUPE_KEY);
  });

  it('delivers the body when the automatic image upload fails', async () => {
    writeFileSync(`${config.session.dataDir}/preview.png`, Buffer.from('89504e470d0a1a0a', 'hex'));
    uploadImageMock.mockRejectedValueOnce(new Error('upload failed'));
    const sessionReply = vi.fn(async (_anchor: string, _card: string) => 'om_reply');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => config.session.dataDir, getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    ds.workingDir = config.session.dataDir;
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
    deliver(ds, { ...finalOutputMsg(), content: 'Ready. ![Preview](preview.png)' }, 'tag', 0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(uploadImageMock).toHaveBeenCalledOnce();
    expect(sessionReply).toHaveBeenCalledOnce();
    expect(sessionReply.mock.calls[0][1]).toContain('Ready.');
    expect(sessionReply.mock.calls[0][1]).toContain('[Image omitted]');
    expect(ds.lastBridgeEmittedUuid).toBe(SCOPED_DEDUPE_KEY);
  });

  it('does not send a completed upload after the adopted worker loses ownership', async () => {
    writeFileSync(`${config.session.dataDir}/preview.png`, Buffer.from('89504e470d0a1a0a', 'hex'));
    let owned = true;
    uploadImageMock.mockImplementationOnce(async () => {
      owned = false;
      return 'img_v3_uploaded_preview';
    });
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => config.session.dataDir, getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    ds.workingDir = config.session.dataDir;
    const complete = vi.fn();
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
    deliver(ds, { ...finalOutputMsg(), content: 'Ready. ![Preview](preview.png)' }, 'tag', 0, complete, () => owned);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(uploadImageMock).toHaveBeenCalledOnce();
    expect(sessionReply).not.toHaveBeenCalled();
    expect(ds.lastBridgeEmittedUuid).toBeUndefined();
    expect(complete).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('forwards an adopt preamble with local screenshots in both sides of the exchange', async () => {
    const sessionReply = vi.fn(async (_anchor: string, _card: string) => 'om_reply');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    ds.session.cliId = 'codex';
    if (!ds.worker) throw new Error('Missing fixture worker');
    __testOnly_setupWorkerHandlers(ds, ds.worker);
    ds.worker.emit('message', {
      type: 'adopt_preamble', turnId: 'turn-adopt',
      userText: 'Check ![Input](/tmp/input.png)',
      assistantText: 'Ready. ![Preview](/tmp/preview.png)',
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(sessionReply).toHaveBeenCalledOnce();
    const card = sessionReply.mock.calls[0][1];
    expect(card).toContain('Ready.');
    expect(card).toContain('Check');
    expect(card).not.toContain('![Input]');
    expect(card).not.toContain('![Preview]');
  });

  it('downgrades only rejected image keys and retries the image-free card with the same UUID', async () => {
    const invalidImage = { response: { status: 400, data: {
      code: 230099, msg: 'Failed to create card content, ErrCode: 200570; ErrMsg: card contains invalid image keys',
    } } };
    const sessionReply = vi.fn()
      .mockRejectedValueOnce(invalidImage)
      .mockRejectedValueOnce(new Error('network error'))
      .mockResolvedValue('om_reply');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    const complete = vi.fn();
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
    deliver(ds, { ...finalOutputMsg(), content: 'Ready. ![Preview](img_v3_rejected)' }, 'tag', 0, complete);
    await vi.advanceTimersByTimeAsync(10);
    expect(sessionReply).toHaveBeenCalledTimes(2);
    expect(ds.lastBridgeEmittedUuid).toBeUndefined();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sessionReply).toHaveBeenCalledTimes(3);
    expect(sessionReply.mock.calls[0][1]).toContain('![Preview](img_v3_rejected)');
    for (const call of sessionReply.mock.calls.slice(1)) {
      expect(call[1]).toContain('Ready.');
      expect(call[1]).toContain('[Image omitted]');
      expect(call[1]).not.toContain('![Preview]');
      expect(call[2]).toBe('interactive');
      expect(call[5].uuid).toBe(sessionReply.mock.calls[0][5].uuid);
    }
    expect(ds.lastBridgeEmittedUuid).toBe(SCOPED_DEDUPE_KEY);
    await vi.waitFor(() => expect(complete).toHaveBeenCalledExactlyOnceWith(true, 'om_reply'));
  });

  it.each([
    { response: { status: 400, data: { code: 230001, msg: 'Invalid request' } } },
    new Error('Request failed with status code 400'),
    new Error('card contains invalid image keys'),
  ])('does not treat an unrelated rejection as permission to downgrade images: %j', async error => {
    const sessionReply = vi.fn().mockRejectedValueOnce(error).mockResolvedValue('om_reply');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
    deliver(ds, { ...finalOutputMsg(), content: 'Ready. ![Preview](img_v3_key)' }, 'tag', 0);
    await vi.advanceTimersByTimeAsync(10);
    expect(sessionReply).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sessionReply).toHaveBeenCalledTimes(2);
    expect(sessionReply.mock.calls[1][1]).toBe(sessionReply.mock.calls[0][1]);
  });

  it('uses the same image-free fallback for an adopt preamble and a flattened SDK error', async () => {
    const sessionReply = vi.fn().mockRejectedValueOnce(new Error(
      'Failed to reply message: ErrCode: 200570; ErrMsg: card contains invalid image keys (code: 230099)',
    )).mockResolvedValue('om_reply');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    if (!ds.worker) throw new Error('Missing fixture worker');
    __testOnly_setupWorkerHandlers(ds, ds.worker);
    ds.worker.emit('message', {
      type: 'adopt_preamble', turnId: 'turn-adopt', userText: 'Show preview',
      assistantText: 'Ready. ![Preview](img_v3_rejected)',
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sessionReply).toHaveBeenCalledTimes(2);
    expect(sessionReply.mock.calls[1][1]).toContain('[Image omitted]');
    expect(sessionReply.mock.calls[1][1]).toContain('Ready.');
    expect(sessionReply.mock.calls[1][1]).not.toContain('![Preview]');
    expect(sessionReply.mock.calls[1][4]).toBe('turn-adopt');
  });

  it('does not send the image fallback after the worker loses ownership', async () => {
    let owned = true;
    const sessionReply = vi.fn(async () => {
      owned = false;
      throw new Error('Failed to reply message: ErrCode: 200570; card contains invalid image keys (code: 230099)');
    });
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    const complete = vi.fn();
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
    deliver(ds, { ...finalOutputMsg(), content: 'Ready. ![Preview](img_v3_key)' }, 'tag', 0, complete, () => owned);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sessionReply).toHaveBeenCalledOnce();
    expect(ds.lastBridgeEmittedUuid).toBeUndefined();
    expect(complete).toHaveBeenCalledExactlyOnceWith(false);
  });

  it.each([['codex', false], ['claude-code', true]] as const)(
    'persists the actual downgraded %s bridge card with an existing message=%s', async (cliId, existing) => {
      vi.useRealTimers();
      getBot('app_test').config.replyCardMode = 'unified';
      const ds = makeDs();
      ds.adoptedFrom = undefined;
      ds.session.cliId = cliId;
      ds.currentTurnId = 'om_image_turn';
      const sessionReply = vi.fn(async () => 'om_image_reply');
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const { updateTurnReplyCard } = await import('../src/core/turn-reply-card.js');
      if (existing) await updateTurnReplyCard(ds, ds.currentTurnId, { kind: 'start' }, sessionReply);
      const error = new Error('ErrCode: 200570; card contains invalid image keys (code: 230099)');
      if (existing) updateMessageMock.mockRejectedValueOnce(error);
      else sessionReply.mockRejectedValueOnce(error);
      const complete = vi.fn();
      const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
      deliver(ds, { ...finalOutputMsg(), turnId: ds.currentTurnId, kind: 'bridge', content: 'Answer. ![Preview](img_v3_rejected)' }, 'tag', 0, complete);
      await vi.waitFor(() => expect(complete).toHaveBeenCalledExactlyOnceWith(true, 'om_image_reply'));
      const { TurnReplyCardStore } = await import('../src/services/turn-reply-card.js');
      const record = new TurnReplyCardStore(config.session.dataDir).read({
        larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId: ds.currentTurnId,
      });
      expect(record?.finalCard).toContain('[Image omitted]');
      expect(record?.lastCard).not.toContain('![Preview]');
      expect(record?.finalDelivered).toBe(true);
      await updateTurnReplyCard(ds, ds.currentTurnId, { kind: 'terminal', phase: 'completed' }, sessionReply);
      expect(updateMessageMock.mock.calls.at(-1)?.[2]).toContain('Answer.');
      expect(updateMessageMock.mock.calls.at(-1)?.[2]).not.toContain('![Preview]');
      expect(sessionReply).toHaveBeenCalledTimes(existing ? 1 : 2);
      expect(ds.lastBridgeEmittedUuid).toBe(SCOPED_DEDUPE_KEY);
    },
  );

  it('routes ordinary bridge final output through the durable handler without direct sessionReply', async () => {
    const sessionReply = vi.fn(async () => 'om_direct_should_not_run');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const {
      __testOnly_deliverFinalOutput: deliver,
      setDurableBridgeFinalOutputHandler,
    } = await import('../src/core/worker-pool.js');
    const durable = vi.fn(async () => ({ kind: 'delivered' as const, messageId: 'om_durable' }));
    setDurableBridgeFinalOutputHandler(durable);
    const ds = makeDs();
    const turnId = 'om_ordinary_durable';
    ds.managedTurnOrigin = { turnId, capability: 'ordinary-capability', preexistingProcessIdentities: [] };
    const onComplete = vi.fn();

    deliver(ds, { ...finalOutputMsg(), turnId }, 'tag', 0, onComplete, () => true,
      { mode: 'thread', rootMessageId: 'om_root' });
    await vi.advanceTimersByTimeAsync(10);

    expect(durable).toHaveBeenCalledWith(expect.objectContaining({
      daemonSession: ds,
      turnId,
      providerUuid: expect.stringMatching(/^bf_/),
      target: { kind: 'reply', messageId: 'om_root', replyInThread: true },
      msgType: 'interactive',
    }));
    expect(durable.mock.calls[0][0]).not.toHaveProperty('frozenScheduledTurnId');
    expect(sessionReply).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(onComplete).toHaveBeenCalledWith(true, 'om_durable'));
  });

  it('freezes scheduled authority at final arrival and preserves it across terminal revocation and retry', async () => {
    const sessionReply = vi.fn(async () => 'om_direct_should_not_run');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const {
      __testOnly_deliverFinalOutput: deliver,
      setDurableBridgeFinalOutputHandler,
    } = await import('../src/core/worker-pool.js');
    const durable = vi.fn()
      .mockRejectedValueOnce(new Error('transient durable failure'))
      .mockResolvedValueOnce({ kind: 'delivered' as const, messageId: 'om_scheduled_durable' });
    setDurableBridgeFinalOutputHandler(durable);
    const ds = makeDs();
    const turnId = 'schedule:a1b2c3d4:00000000-0000-4000-8000-000000000000';
    ds.managedTurnOrigin = { turnId, capability: 'capability', preexistingProcessIdentities: [] };
    const onComplete = vi.fn();

    deliver(ds, { ...finalOutputMsg(), turnId }, 'tag', 0, onComplete, () => true,
      { mode: 'thread', rootMessageId: 'om_root' });
    // turn_terminal wins before the asynchronous durable handler runs.
    ds.managedTurnOrigin = undefined;
    await vi.advanceTimersByTimeAsync(30_000);

    expect(durable).toHaveBeenCalledTimes(2);
    for (const [request] of durable.mock.calls) {
      expect(request).toMatchObject({ turnId, frozenScheduledTurnId: turnId });
    }
    expect(sessionReply).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(onComplete).toHaveBeenCalledWith(true, 'om_scheduled_durable'));
  });

  it('keeps the reply-card write fence on the non-primary final path', async () => {
    vi.useRealTimers();
    const bot = getBot('app_test');
    Object.assign(bot.config, { replyCardMode: 'unified', apiOnly: false });
    vi.mocked(getBot).mockReturnValue(bot);
    let beforeWrite: (() => void | Promise<void>) | undefined;
    const sessionReply = vi.fn(async (...args: any[]) => {
      beforeWrite = args[5]?.beforeWrite;
      return 'om_reply';
    });
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    const onComplete = vi.fn();
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');

    deliver(ds, { ...finalOutputMsg(), kind: 'bridge', turnId: 'om_fenced_final' },
      'tag', 0, onComplete, () => true);
    await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledOnce());

    // Delivery continues asynchronously after sessionReply returns. Wait for
    // its completion before changing policy to exercise the retained fence.
    await vi.waitFor(() => expect(onComplete).toHaveBeenCalledWith(true, 'om_reply'));
    expect(beforeWrite).toBeTypeOf('function');
    bot.config.apiOnly = true;
    await expect(Promise.resolve().then(() => beforeWrite!()))
      .rejects.toThrow('Reply-card turn no longer owns delivery');
    bot.config.apiOnly = false;
    await vi.waitFor(() => expect(onComplete).toHaveBeenCalledWith(true, 'om_reply'));
  });

  it('fails closed on an ambiguous durable settlement without falling back to direct delivery', async () => {
    const sessionReply = vi.fn(async () => 'om_direct_should_not_run');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const {
      __testOnly_deliverFinalOutput: deliver,
      setDurableBridgeFinalOutputHandler,
    } = await import('../src/core/worker-pool.js');
    setDurableBridgeFinalOutputHandler(vi.fn(async () => ({
      kind: 'ambiguous' as const,
      error: 'provider result unknown',
    })));
    const ds = makeDs();
    const onComplete = vi.fn();

    deliver(ds, finalOutputMsg(), 'tag', 0, onComplete, () => true,
      { mode: 'thread', rootMessageId: 'om_root' });
    await vi.advanceTimersByTimeAsync(10);

    expect(sessionReply).not.toHaveBeenCalled();
    expect(ds.agentAttention).toMatchObject({
      kind: 'blocked',
      reason: 'Durable final output is ambiguous: provider result unknown',
    });
    expect(onComplete).toHaveBeenCalledWith(false);
  });

  it.each([undefined, 'native_before_fork'])('binds prepared native input to its reserved worker before execution (native=%s)', async nativeSessionId => {
    const ds = makeDs();
    ds.session.cliId = 'claude-code';
    ds.session.cliSessionId = nativeSessionId;
    ds.session.workerGeneration = 3;
    ds.workerGeneration = 3;
    const binding = { appId: ds.larkAppId, chatId: ds.chatId, sessionId: ds.session.sessionId, turnId: 'om_prepared', workerGeneration: 2,
      epoch: groupContextEpoch(ds.session.sessionId, nativeSessionId, 'claude-code', 'om_prepared') };
    writePreparedGroupContext({ ...binding, createdAt: Date.now(), body: '', includedSeqs: [], throughSeq: 0, incomplete: false }, config.session.dataDir);
    bindGroupContextDelivery(binding, config.session.dataDir);
    const workerPool = await import('../src/core/worker-pool.js') as any;
    expect(workerPool.__testOnly_bindPreparedGroupContextWorker).toBeTypeOf('function');
    workerPool.__testOnly_bindPreparedGroupContextWorker(ds, 'om_prepared', 3);
    expect(readGroupContextDeliveryBinding(binding.appId, binding.chatId, binding.turnId, config.session.dataDir))
      .toEqual({ ...binding, workerGeneration: 3 });
    ds.session.cliSessionId = 'replacement_native';
    ds.session.workerGeneration = 4;
    ds.workerGeneration = 4;
    if (nativeSessionId) {
      workerPool.__testOnly_bindPreparedGroupContextWorker(ds, 'om_prepared', 4);
      expect(readGroupContextDeliveryBinding(binding.appId, binding.chatId, binding.turnId, config.session.dataDir)?.workerGeneration).toBe(3);
    }
  });

  it('binds an adopted bridge input before its real reservation callback can dispatch', async () => {
    initWorkerPool({ sessionReply: vi.fn(async () => 'unused'), getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    ds.session.cliId = 'claude-code';
    ds.session.cliSessionId = 'native_adopted';
    ds.session.workerGeneration = 2;
    ds.workerGeneration = 2;
    const binding = { appId: ds.larkAppId, chatId: ds.chatId, sessionId: ds.session.sessionId, turnId: 'om_adopted', workerGeneration: 2,
      epoch: groupContextEpoch(ds.session.sessionId, ds.session.cliSessionId, 'claude-code', 'om_adopted') };
    writePreparedGroupContext({ ...binding, createdAt: Date.now(), body: '', includedSeqs: [], throughSeq: 0, incomplete: false }, config.session.dataDir);
    bindGroupContextDelivery(binding, config.session.dataDir);
    const stopBeforeSpawn = new Error('test stops before worker spawn');
    let recordedGeneration: number | undefined;
    const { forkAdoptWorker } = await import('../src/core/worker-pool.js');
    expect(() => forkAdoptWorker(ds, { prompt: 'prepared native input', turnId: binding.turnId,
      onWorkerGenerationReserved: generation => {
        expect(generation).toBe(3);
        recordedGeneration = readGroupContextDeliveryBinding(binding.appId, binding.chatId, binding.turnId, config.session.dataDir, binding.epoch)?.workerGeneration;
        throw stopBeforeSpawn;
      } })).toThrow(stopBeforeSpawn);
    expect(recordedGeneration).toBe(3);
    expect(ds.worker?.kill).not.toHaveBeenCalled();
  });

  it('keeps Grok legacy activity from creating an extra native process message', async () => {
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.session.cliId = 'grok';
    ds.currentTurnId = 'om_grok_legacy';
    const sessionReply = vi.fn(async () => 'om_unexpected');
    getBot('app_test').config.replyCardMode = 'legacy';
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    vi.mocked(getBotClient).mockClear();
    ds.worker!.emit('message', { type: 'thinking_update', sessionId: ds.session.sessionId, turnId: ds.currentTurnId,
      entries: [{ kind: 'text', text: 'Public progress' }] });
    await Promise.resolve();
    expect(getBotClient).not.toHaveBeenCalled();
    expect(sessionReply).not.toHaveBeenCalled();
    expect(ds.lastThinkingUpdate?.entries).toEqual([{ kind: 'text', text: 'Public progress' }]);
  });

  it.each([
    ['grok', 'codex', false, false], ['codex', 'grok', false, true], ['grok', 'codex', true, true],
  ] as const)('uses frozen %s instead of stale %s for legacy activity (forced=%s)', async (frozen, stale, forced, expected) => {
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.session.cliId = stale;
    ds.session.cliLaunchSnapshot = {
      version: 1, state: 'resolved', entryId: 'fixture', cliId: frozen, cliRuntime: null,
      cliPathOverride: null, wrapperCli: null, model: null, reasoningEffort: null, launchShell: null, startupCommands: [],
    };
    ds.currentTurnId = 'om_frozen_legacy';
    ds.cotForced = forced;
    getBot('app_test').config.replyCardMode = 'legacy';
    initWorkerPool({ sessionReply: vi.fn(), getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    const handler = vi.spyOn(cotMessage, 'handleCotThinkingUpdate').mockReturnValue(true);
    try {
      ds.worker!.emit('message', { type: 'thinking_update', sessionId: ds.session.sessionId, turnId: ds.currentTurnId,
        entries: [{ kind: 'text', text: 'Public progress' }] });
      await Promise.resolve();
      expect(handler).toHaveBeenCalledTimes(expected ? 1 : 0);
    } finally { handler.mockRestore(); }
  });

  it.each([false, true])('settles only the superseded Grok card before its successor finishes (activity=%s)', async activity => {
    vi.useRealTimers();
    getBot('app_test').config.replyCardMode = 'unified';
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.session.cliId = 'grok';
    ds.currentTurnId = 'om_second';
    ds.replyCardRunningTurnId = 'om_second';
    let sent = 0;
    const sessionReply = vi.fn(async () => `om_card_${++sent}`);
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    const { updateTurnReplyCard } = await import('../src/core/turn-reply-card.js');
    const { TurnReplyCardStore } = await import('../src/services/turn-reply-card.js');
    const store = new TurnReplyCardStore(config.session.dataDir);
    const key = { larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId: 'om_first' };
    await updateTurnReplyCard(ds, 'om_first', { kind: 'start' }, sessionReply);
    await updateTurnReplyCard(ds, 'om_second', { kind: 'start' }, sessionReply);
    const secondBefore = store.read({ ...key, turnId: 'om_second' });
    const queue = new CodexBridgeQueue(() => 10_000);
    queue.setCotObserver((entries, turn) => ds.worker!.emit('message', {
      type: 'thinking_update', sessionId: ds.session.sessionId, turnId: turn.turnId, entries,
    }));
    queue.setCotSupersededObserver(turn => ds.worker!.emit('message', {
      type: 'thinking_superseded', sessionId: ds.session.sessionId, turnId: turn.turnId,
    }));
    queue.mark('om_first', 'first input', 10_000);
    queue.mark('om_second', 'second input', 10_000);
    queue.ingest([{ uuid: 'user1', timestampMs: 10_000, kind: 'user', text: 'first input' },
      ...(activity ? [{ uuid: 'tool1', timestampMs: 10_001, kind: 'cot' as const, text: '',
        cotEntries: [{ kind: 'tool_call' as const, id: 'read1', name: 'Read', args: '{}', subject: 'README.md' }] }] : []),
      { uuid: 'user2', timestampMs: 10_002, kind: 'user', text: 'second input' },
    ]);
    // Wait for the whole superseded-card publication to settle: phase is
    // persisted before the card PATCH and tools land in a later write, so
    // reading lastCard/tools immediately after phase can race under shard load.
    await vi.waitFor(() => {
      const settled = store.read(key);
      expect(settled?.phase).toBe('superseded');
      expect(settled?.lastCard).toContain('已由后续消息接续');
      expect(settled?.tools).toHaveLength(activity ? 1 : 0);
    }, { timeout: 5000 });
    const first = store.read(key)!;
    expect(first.lastCard).not.toContain('stop_turn');
    expect(store.read({ ...key, turnId: 'om_second' })).toEqual(secondBefore);
    expect(ds.replyCardRunningTurnId).toBe('om_second');
    expect(ds.worker!.send).not.toHaveBeenCalled();
    expect(queue.drainEmittable()).toEqual([]);
    ds.worker!.emit('message', { type: 'thinking_superseded', sessionId: 'wrong-session', turnId: 'om_second' });
    ds.worker!.emit('message', { type: 'thinking_superseded', sessionId: ds.session.sessionId, turnId: 'om_second', dispatchAttempt: 99 });
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(store.read({ ...key, turnId: 'om_second' })).toEqual(secondBefore);
    expect(store.read({ ...key, turnId: 'om_second', dispatchAttempt: 99 })).toBeUndefined();
    queue.ingest([{ uuid: 'final2', timestampMs: 10_003, kind: 'assistant_final', text: 'Merged answer.' }]);
    const [final] = queue.drainEmittable();
    expect(final.turnId).toBe('om_second');
    ds.worker!.emit('message', { type: 'final_output', sessionId: ds.session.sessionId, turnId: final.turnId,
      kind: 'bridge', content: final.finalText, lastUuid: 'merged-final' });
    ds.worker!.emit('message', { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: final.turnId, status: 'completed' });
    await vi.waitFor(
      () => expect(store.read({ ...key, turnId: 'om_second' })).toMatchObject({ phase: 'completed', finalText: 'Merged answer.' }),
      { timeout: 5_000, interval: 50 },
    );
    expect(store.read(key)?.phase).toBe('superseded');
    expect(sessionReply).toHaveBeenCalledTimes(2);
  });

  it.each([['claude-code', 'bridge'], ['claude-code', 'explicit'], ['grok', 'bridge'], ['grok', 'explicit']] as const)('keeps the %s %s answer and Oncall source in the existing reply card', async (cliId, source) => {
    vi.useRealTimers();
    const bot = getBot('app_test');
    bot.config.replyCardMode = 'unified';
    bot.config.oncallGroup = { enabled: true, chatIds: ['oc_chat'] };
    vi.mocked(getBot).mockReturnValue(bot);
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.scope = 'thread';
    ds.session.cliId = cliId;
    ds.currentTurnId = 'om_managed_turn';
    const sessionReply = vi.fn(async () => 'om_managed_reply');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    const { updateTurnReplyCard } = await import('../src/core/turn-reply-card.js');
    await updateTurnReplyCard(ds, ds.currentTurnId, { kind: 'start' },
      (body, type, uuid) => sessionReply(ds.session.rootMessageId, body, type, ds.larkAppId, ds.currentTurnId, { uuid }));
    if (source === 'explicit') {
      const { attachOncallGroupButton } = await import('../src/im/lark/oncall-group.js');
      const card = attachOncallGroupButton(JSON.stringify({ schema: '2.0', body: { elements: [
        { tag: 'markdown', content: '显式完整答复' },
      ] } }), bot.config.oncallGroup, ds.chatId);
      await updateTurnReplyCard(ds, ds.currentTurnId, { kind: 'final', text: '显式完整答复', card, source },
        async () => 'om_managed_reply');
    }
    ds.worker!.emit('message', { type: 'thinking_update', sessionId: ds.session.sessionId, turnId: ds.currentTurnId,
      entries: [{ kind: 'tool_call', id: 'read-1', name: 'Read', args: '{}', subject: 'README.md' }] });
    ds.worker!.emit('message', { type: 'final_output', sessionId: ds.session.sessionId, turnId: ds.currentTurnId,
      kind: 'bridge', content: '同卡完整答复', lastUuid: 'managed-final' });
    ds.worker!.emit('message', { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: ds.currentTurnId,
      status: 'completed', durationMs: 2300, completedAtMs: Date.now() });
    const expectedAnswer = source === 'explicit' ? '显式完整答复' : '同卡完整答复';
    const { OncallGroupStore } = await import('../src/services/oncall-group-store.js');
    const { TurnReplyCardStore } = await import('../src/services/turn-reply-card.js');
    const replyStore = new TurnReplyCardStore(config.session.dataDir);
    const replyKey = { larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId: ds.currentTurnId };
    await vi.waitFor(() => {
      expect(replyStore.read(replyKey)).toMatchObject({ phase: 'completed', finalDelivered: true });
      expect(updateMessageMock.mock.calls.some(call => call[2]?.includes(expectedAnswer) && call[2]?.includes('已完成') && call[2]?.includes('oncall_group_create'))).toBe(true);
      expect(new OncallGroupStore(config.session.dataDir).findSource('app_test', 'om_managed_reply'))
        .toMatchObject({ chatId: 'oc_chat', questionId: ds.currentTurnId, answer: expectedAnswer });
      // The bridge final settles after an explicit answer already completed the card; the next case reuses this turn key.
      expect(ds.lastBridgeEmittedUuid).toBe(`${ds.session.sessionId}:managed-final`);
    }, { timeout: 5000 });
    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(updateMessageMock.mock.calls.every(call => call[1] === 'om_managed_reply')).toBe(true);
    const record = replyStore.read(replyKey);
    if (source === 'bridge') expect(record?.tools[0]?.subject).toBe('README.md');
    expect(record?.finalDelivered).toBe(true);
    expect(record?.finalSource).toBe(source);
  });

  it.each([
    { cliId: 'claude-code', configuredMode: 'legacy' },
    { cliId: 'minimax', configuredMode: 'unified' },
  ] as const)('attaches private Oncall to $cliId legacy final cards (configured=$configuredMode)', async ({ cliId, configuredMode }) => {
    vi.useRealTimers();
    const bot = getBot('app_test');
    bot.config.cliId = cliId;
    bot.config.replyCardMode = configuredMode;
    bot.config.oncallGroup = { enabled: true, chatIds: ['oc_source'] };
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.session.cliId = cliId;
    ds.session.chatId = ds.chatId = 'oc_private_dm';
    ds.session.chatType = ds.chatType = 'p2p';
    ds.session.rootMessageId = 'om_private_legacy_root';
    ds.session.scope = ds.scope = 'thread';
    ds.currentTurnId = `om_private_${cliId}_turn`;
    const binding = {
      appId: ds.larkAppId, groupChatId: 'oc_source', groupMessageId: `om_${cliId}_source`,
      chatId: ds.chatId, rootMessageId: 'om_private_legacy_root', ownerOpenId: 'ou_owner', createdAtMs: Date.now(),
    };
    const { OncallPrivateIntakeStore } = await import('../src/services/oncall-private-intake.js');
    new OncallPrivateIntakeStore(config.session.dataDir).record(binding);
    const sessionReply = vi.fn(async () => `om_${cliId}_legacy_answer`);
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
    deliver(ds, { type: 'final_output', kind: 'bridge', content: 'private answer', lastUuid: `uuid-${cliId}`,
      turnId: ds.currentTurnId }, 'private-legacy', 0);
    const { OncallGroupStore } = await import('../src/services/oncall-group-store.js');
    const groups = new OncallGroupStore(config.session.dataDir);
    await vi.waitFor(() => {
      expect(sessionReply).toHaveBeenCalledOnce();
      expect(sessionReply.mock.calls[0]?.[1]).toContain('oncall_group_create');
      expect(groups.findSource(ds.larkAppId, `om_${cliId}_legacy_answer`)).toMatchObject({
        chatId: 'oc_private_dm', questionId: ds.currentTurnId, answer: '',
        privateIntake: { groupChatId: 'oc_source', ownerOpenId: 'ou_owner', rootMessageId: 'om_private_legacy_root' },
      });
    }, { timeout: 5000 });
  });

  it.each([
    ['claude-code', 'on'], ['claude-code', 'bot-off'], ['claude-code', 'chat-off'],
    ['codex', 'on'], ['codex', 'bot-off'], ['codex', 'chat-off'],
    ['grok', 'on'], ['grok', 'bot-off'], ['grok', 'chat-off'],
  ] as const)('%s unified replies keep the %s status card independent through ready and final output', async (cliId, statusMode) => {
    vi.useRealTimers();
    const bot = getBot('app_test');
    Object.assign(bot.config, { replyCardMode: 'unified', disableStreamingCard: statusMode === 'bot-off',
      noCardChats: statusMode === 'chat-off' ? ['oc_chat'] : [] });
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.scope = 'thread';
    ds.session.cliId = cliId;
    ds.workerReady = true;
    ds.currentTurnId = ds.streamCardPendingTurnId = 'om_independent_turn';
    ds.streamCardPending = true;
    ds.lastScreenStatus = 'working';
    const sessionReply = vi.fn(async (_root: string, body: string) => body === '{}' ? 'om_status' : 'om_answer');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    // Admission and another starting-card trigger may race before either POST finishes.
    await Promise.all([
      postTurnStartingCard(ds, sessionReply, ds.currentTurnId),
      postTurnStartingCard(ds, sessionReply, ds.currentTurnId),
    ]);
    const expectedPosts = statusMode === 'on' ? 2 : 1;
    expect(sessionReply).toHaveBeenCalledTimes(expectedPosts);
    expect(ds.streamCardId).toBe(statusMode === 'on' ? 'om_status' : undefined);
    ds.worker!.emit('message', { type: 'ready', port: 9999, token: 'test-token', turnId: ds.currentTurnId });
    await vi.waitFor(() => expect(ds.workerPort).toBe(9999));
    if (statusMode === 'on') {
      await vi.waitFor(() => expect(updateMessageMock.mock.calls.some(call => call[1] === 'om_status')).toBe(true));
    }
    ds.worker!.emit('message', { type: 'final_output', sessionId: ds.session.sessionId, turnId: ds.currentTurnId,
      kind: 'bridge', content: '独立开关不影响完整答复', lastUuid: 'independent-final' });
    await vi.waitFor(() => expect(updateMessageMock.mock.calls.some(call =>
      call[1] === 'om_answer' && call[2]?.includes('独立开关不影响完整答复'))).toBe(true), { timeout: 5000 });
    expect(sessionReply).toHaveBeenCalledTimes(expectedPosts);
    expect(updateMessageMock.mock.calls.filter(call => call[2]?.includes('独立开关不影响完整答复'))
      .every(call => call[1] === 'om_answer')).toBe(true);
    if (statusMode !== 'on') expect(updateMessageMock.mock.calls.every(call => call[1] === 'om_answer')).toBe(true);
  });

  it('does not let a delayed reply POST overwrite the successor status-card identity', async () => {
    vi.useRealTimers();
    getBot('app_test').config.replyCardMode = 'unified';
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.scope = 'thread';
    ds.session.cliId = 'claude-code';
    ds.workerReady = true;
    ds.currentTurnId = ds.streamCardPendingTurnId = 'om_old';
    ds.streamCardPending = true;
    let resolveOldReply!: (id: string) => void;
    const oldReply = new Promise<string>(resolve => { resolveOldReply = resolve; });
    const sessionReply = vi.fn(async (_root: string, body: string, _type?: string, _app?: string, turnId?: string) => {
      if (body === '{}') return `status_${turnId}`;
      return turnId === 'om_old' ? oldReply : `reply_${turnId}`;
    });
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
    const oldPost = postTurnStartingCard(ds, sessionReply, 'om_old');
    await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledTimes(2));
    expect(ds.streamCardId).toBe('status_om_old');
    ds.currentTurnId = ds.streamCardPendingTurnId = 'om_next';
    ds.streamCardPending = true;
    ds.streamCardTurnGeneration = (ds.streamCardTurnGeneration ?? 0) + 1;
    await expect(postTurnStartingCard(ds, sessionReply, 'om_next')).resolves.toBe(true);
    resolveOldReply('reply_om_old');
    await expect(oldPost).resolves.toBe(true);
    expect(ds.streamCardId).toBe('status_om_next');
    expect(ds.streamCardPending).toBe(false);
    expect(sessionReply).toHaveBeenCalledTimes(4);
  });

  it.each(['unified', 'unified-status-off', 'legacy'] as const)('waits quietly for the worker receipt with no late notice in %s mode', async mode => {
    vi.useRealTimers();
    const bot = getBot('app_test');
    bot.config.replyCardMode = mode === 'legacy' ? 'legacy' : 'unified';
    bot.config.disableStreamingCard = mode === 'unified-status-off';
    vi.mocked(getBot).mockReturnValue(bot);
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.scope = 'thread';
    ds.session.cliId = 'claude-code';
    ds.workerGeneration = ds.session.workerGeneration = 1;
    ds.currentTurnId = 'om_delayed_turn';
    (ds.worker!.send as ReturnType<typeof vi.fn>).mockImplementation((_message, callback) => { callback?.(null); return true; });
    const sessionReply = vi.fn(async () => 'om_wait_card');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const { updateTurnReplyCard } = await import('../src/core/turn-reply-card.js');
    await updateTurnReplyCard(ds, ds.currentTurnId, { kind: 'refresh' },
      (body, type, uuid) => sessionReply(ds.session.rootMessageId, body, type, ds.larkAppId, ds.currentTurnId, { uuid }));
    const beforeEnqueueReplies = sessionReply.mock.calls.length;
    const beforeEnqueueTypes = sessionReply.mock.calls.map(call => call[2]);
    const enqueuedAt = Date.now();
    expect(sendWorkerInput(ds, 'hello', ds.currentTurnId)).toBe(true);
    // The old 2s "delivery delayed" nudge (text in legacy, card refresh in
    // unified) has been removed: a turn waiting for its worker receipt must stay
    // completely quiet now. Wait past the old settlement window and assert no
    // new outgoing message of any kind was produced.
    await new Promise(resolve => setTimeout(resolve, 2_500));
    expect(sessionReply).toHaveBeenCalledTimes(beforeEnqueueReplies);
    expect(sessionReply.mock.calls.map(call => call[2])).toEqual(beforeEnqueueTypes);
    expect(sessionReply.mock.calls.every(call => call[2] !== 'text')).toBe(true);
    if (mode !== 'legacy') {
      const { TurnReplyCardStore } = await import('../src/services/turn-reply-card.js');
      // No quiet card refresh either: the stored card must not have been
      // rewritten after enqueue.
      expect(new TurnReplyCardStore(config.session.dataDir).read({
        larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId: ds.currentTurnId!,
      })?.updatedAtMs).not.toBeGreaterThan(enqueuedAt);
    }
  });

  it('shows opt-in execution timing from the current final, never the next turn', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
    const bot = getBot('app_test');
    const ds = makeDs();
    ds.currentTurnId = 'newer-queued-turn';
    ds.turnReceivedAtMs = new Map([['turn-1', 1000], ['newer-queued-turn', 9000]]);
    const msg = { ...finalOutputMsg(), durationMs: 23400, executionStartedAtMs: 4200 };

    deliver(ds, msg, 'tag', 0);
    await vi.advanceTimersByTimeAsync(10);
    expect(sessionReply.mock.calls[0][1]).not.toContain('执行耗时');

    bot.config.showReplyTiming = true;
    ds.session.cliId = 'codex-app';
    deliver(ds, { ...msg, durationMs: undefined, codexAppSettlement: {
      requestId: 'req', generation: 'gen', seq: 1, dispatchId: 'dispatch', durationMs: 23400,
    } }, 'tag', 0);
    await vi.advanceTimersByTimeAsync(10);
    expect(sessionReply.mock.calls[1][1]).toContain('等待 3.2 秒');
    expect(sessionReply.mock.calls[1][1]).toContain('执行耗时 23.4 秒');
    expect(sessionReply.mock.calls[1][4]).toBe(msg.turnId);

    ds.session.cliId = 'claude-code';
    deliver(ds, { ...msg, durationMs: 1200 }, 'tag', 0);
    await vi.advanceTimersByTimeAsync(10);
    expect(sessionReply.mock.calls[2][1]).toContain('执行耗时 1.2 秒');

    deliver(ds, finalOutputMsg(), 'tag', 0);
    await vi.advanceTimersByTimeAsync(10);
    expect(sessionReply.mock.calls[3][1]).not.toContain('执行耗时');
    expect(sessionReply.mock.calls[3][1]).not.toContain('等待');
  });

  it('zero-prompt final reports the exact old turn dispatch root, while ordinary bots never auto-report', async () => {
    const onZeroPromptFinal = vi.fn(async () => {});
    initWorkerPool({ sessionReply: vi.fn(async () => 'om_reply'), onZeroPromptFinal,
      getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.scope = 'chat';
    ds.currentTurnId = 'turn-next';
    ds.currentReplyTarget = { mode: 'thread', rootMessageId: 'om_next', turnId: 'turn-next' } as any;
    ds.session.promptInjection = 'none';
    ds.initConfig = { promptInjection: 'default' } as any;
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
    deliver(ds, finalOutputMsg(), 'tag', 0, undefined, () => true,
      { mode: 'thread', rootMessageId: 'om_original' });
    await vi.advanceTimersByTimeAsync(2000);
    expect(onZeroPromptFinal).toHaveBeenCalledWith(ds, {
      turnId: 'turn-1', content: 'final answer', dispatchRoot: 'om_original',
    });
    expect(ds.lastBridgeEmittedUuid).toBe(SCOPED_DEDUPE_KEY);
    ds.session.promptInjection = 'default';
    deliver(ds, { ...finalOutputMsg(), lastUuid: 'other', turnId: 'turn-next' }, 'tag', 0);
    await vi.advanceTimersByTimeAsync(2000);
    expect(onZeroPromptFinal).toHaveBeenCalledTimes(1);
  });

  it('settles the visible final once even when the independent lead report rejects', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    const onZeroPromptFinal = vi.fn(async () => { throw new Error('lead offline'); });
    const onComplete = vi.fn();
    initWorkerPool({ sessionReply, onZeroPromptFinal,
      getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.initConfig = { promptInjection: 'none' } as any;
    ds.currentTurnId = 'turn-1';
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
    deliver(ds, finalOutputMsg(), 'tag', 0, onComplete);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(onZeroPromptFinal).toHaveBeenCalledTimes(1);
    expect(ds.lastBridgeEmittedUuid).toBe(SCOPED_DEDUPE_KEY);
    expect(ds.completedIdleTurnId).toBe('turn-1');
    await vi.waitFor(() => expect(onComplete).toHaveBeenCalledWith(true, 'om_reply'));
  });

  it('commits dedup uuid only after a successful sessionReply', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    const closeSession = vi.fn();
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession,
    });

    // Drive the case 'final_output' by invoking the registered handler.
    // setupWorkerHandlers attaches handler when a worker is forked, but we
    // bypass that: invoke the callback by emitting a message to the
    // EventEmitter that the live `worker.on('message')` registers. The
    // simplest path is to fork the worker via forkAdoptWorker — but that
    // spawns a real process. Instead we rely on the case branch's
    // self-contained behavior by importing deliverFinalOutput indirectly
    // via firing the IPC 'message' event after attaching a listener that
    // mirrors the case branch.
    //
    // Implementation detail: setupWorkerHandlers is internal; we exercise
    // it by directly calling the IPC entry. Since deliverFinalOutput is
    // file-private, we reach it through the public IPC dispatch.

    const ds = makeDs();
    // Hand-wired dispatcher that mirrors the relevant case branch in
    // setupWorkerHandlers. Keeping it here keeps the test independent of
    // unrelated card/state plumbing.
    const dispatcher = async (msg: WorkerToDaemon) => {
      if (msg.type !== 'final_output') return;
      if (!msg.content || !msg.content.trim()) return;
      if (msg.lastUuid && ds.lastBridgeEmittedUuid === `${msg.sessionId ?? ds.session.sessionId}:${msg.lastUuid}`) return;
      // Direct call to the public path:
      const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
      __testOnly_deliverFinalOutput(ds, msg, 'tag', 0);
    };

    await dispatcher(finalOutputMsg());
    // First attempt is delayed 0ms; flush microtasks + timers
    await vi.advanceTimersByTimeAsync(10);
    await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledTimes(1));
    expect(sessionReply.mock.calls[0][4]).toBe('turn-1');
    expect(ds.lastBridgeEmittedUuid).toBe(SCOPED_DEDUPE_KEY);
  });

  it('strict topic policy blocks automatic final output before publishing', async () => {
    const current = getBot('app_test');
    vi.mocked(getBot).mockReturnValue({ ...current, config: { ...current.config, topicUnavailablePolicy: 'stop' } } as any);
    const sessionReply = vi.fn(async () => 'om_sent');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    // The blocked state must be pushed to Dashboard immediately, not wait for the
    // next row refresh (every other attention raise in worker-pool calls
    // publishAttentionPatch alongside the in-memory flag).
    const patches: any[] = [];
    const off = dashboardEventBus.subscribe(event => {
      if (event.type === 'session.update' && event.body.sessionId === ds.session.sessionId) patches.push(event.body.patch);
    });
    try {
      const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
      __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0, undefined, undefined, { mode: 'thread', rootMessageId: 'om_root' });
      await vi.advanceTimersByTimeAsync(10);
      expect(topicDetailMock).toHaveBeenCalledWith('app_test', 'om_root');
      const lookups = topicDetailMock.mock.calls.length;
      await vi.advanceTimersByTimeAsync(30000);
      expect(topicDetailMock).toHaveBeenCalledTimes(lookups);
      expect(ds.agentAttention).toMatchObject({ kind: 'blocked', reason: expect.stringContaining('TOPIC_SEND_BLOCKED') });
      expect(patches.some(patch => patch.agentAttention?.kind === 'blocked')).toBe(true);
      expect(sessionReply).not.toHaveBeenCalled();
      expect(ds.lastBridgeEmittedUuid).toBeUndefined();
    } finally { off(); }
  });

  it('shares the automatic final precheck with the provider send boundary', async () => {
    const current = getBot('app_test');
    vi.mocked(getBot).mockReturnValue({ ...current, config: { ...current.config, topicUnavailablePolicy: 'stop' } } as any);
    topicDetailMock.mockResolvedValueOnce({ items: [{ message_id: 'om_root', deleted: false }] });
    const sessionReply = vi.fn(async (...args: any[]) => {
      await args[5].topicMessageLookup('app_test', 'om_root');
      return 'om_sent';
    });
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const before = topicDetailMock.mock.calls.length;
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    __testOnly_deliverFinalOutput(makeDs(), finalOutputMsg(), 'tag', 0, undefined, undefined, { mode: 'thread', rootMessageId: 'om_root' });
    await vi.advanceTimersByTimeAsync(10);
    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(topicDetailMock.mock.calls.length - before).toBe(1);
  });

  it('turnFailed final_output on a session WITHOUT a human recipient @mentions the bot admin', async () => {
    // Bot-to-bot dispatched sessions are ownerless: a model-gateway failure
    // card would otherwise ping nobody and scroll by silently.
    vi.mocked(getOwnerOpenId).mockReturnValue('ou_admin_human');
    const sessionReply = vi.fn(async () => 'om_failed_notice');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs(); // no session.ownerOpenId → no footer recipient
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    __testOnly_deliverFinalOutput(ds, { ...finalOutputMsg(), content: '⚠️ 模型网关故障', turnFailed: true }, 'tag', 0);
    await vi.advanceTimersByTimeAsync(10);
    expect(String(sessionReply.mock.calls[0][1])).toContain('<at id=ou_admin_human></at>');
  });

  it('turnFailed final_output with a human footer recipient does NOT add the admin fallback mention', async () => {
    // The owner is already addressed by the card footer's <at>; a second
    // body mention would double-ping.
    vi.mocked(getOwnerOpenId).mockReturnValue('ou_admin_human');
    const sessionReply = vi.fn(async () => 'om_failed_owner_notice');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    ds.session.ownerOpenId = 'ou_session_owner';
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    __testOnly_deliverFinalOutput(ds, { ...finalOutputMsg(), content: '⚠️ 模型网关故障', turnFailed: true }, 'tag', 0);
    await vi.advanceTimersByTimeAsync(10);
    const sent = String(sessionReply.mock.calls[0][1]);
    expect(sent).not.toContain('ou_admin_human');
    expect(sent).toContain('<at id=ou_session_owner></at>');
  });

  describe('failure notice wakes the dispatching bot', () => {
    // A bot @-dispatched this turn. When it fails, the dispatcher only wakes on
    // an @, so the failure card must address it (rate-limited per session).
    const failedTurn = (turnId: string) => ({
      ...finalOutputMsg(), turnId, lastUuid: `uuid-${turnId}`, content: '⚠️ 模型网关故障', turnFailed: true,
    });
    const seedRequester = (ds: DaemonSession, turnId: string, openId: string, isBot: boolean) => {
      ds.session.replyTargets = { ...(ds.session.replyTargets ?? {}), [turnId]: {
        updatedAt: new Date().toISOString(), rootMessageId: 'om_root', senderOpenId: openId,
        participants: [{ openId, isBot }],
      } };
    };
    const mentions = (card: unknown) => [...String(card).matchAll(/<at id=(ou_\w+)><\/at>/g)].map(m => m[1]);

    beforeEach(async () => {
      const { resetFailureDispatcherMentionsForTest } = await import('../src/core/failure-notice-dispatcher-mention.js');
      resetFailureDispatcherMentionsForTest();
      vi.mocked(getOwnerOpenId).mockReturnValue('ou_admin_human');
    });

    it('@mentions the dispatching bot alongside the admin', async () => {
      const sessionReply = vi.fn(async () => 'om_failed_notice');
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs();
      ds.adoptedFrom = undefined;
      seedRequester(ds, 'om_dispatch_1', 'ou_dispatcher_bot', true);
      const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js') as any;
      deliver(ds, failedTurn('om_dispatch_1'), 'tag', 0);
      await vi.advanceTimersByTimeAsync(10);
      expect(sessionReply).toHaveBeenCalledOnce();
      const card = String(sessionReply.mock.calls[0][1]);
      expect(mentions(card)).toEqual(expect.arrayContaining(['ou_dispatcher_bot', 'ou_admin_human']));
      expectBodyOnlyMention(card, 'ou_dispatcher_bot');
    });

    it('does not @mention a human requester as a dispatcher', async () => {
      const sessionReply = vi.fn(async () => 'om_failed_notice');
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs();
      ds.adoptedFrom = undefined;
      seedRequester(ds, 'om_human_1', 'ou_human_requester', false);
      const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js') as any;
      deliver(ds, failedTurn('om_human_1'), 'tag', 0);
      await vi.advanceTimersByTimeAsync(10);
      expect(mentions(sessionReply.mock.calls[0][1])).not.toContain('ou_admin_human');
      expect(mentions(sessionReply.mock.calls[0][1]).filter(id => id === 'ou_human_requester')).toHaveLength(1);
    });

    it('never @mentions the dispatcher on a successful final', async () => {
      const sessionReply = vi.fn(async () => 'om_ok');
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs();
      ds.adoptedFrom = undefined;
      seedRequester(ds, 'om_dispatch_ok', 'ou_dispatcher_bot', true);
      const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js') as any;
      deliver(ds, { ...finalOutputMsg(), turnId: 'om_dispatch_ok', lastUuid: 'uuid-ok' }, 'tag', 0);
      await vi.advanceTimersByTimeAsync(10);
      expect(mentions(sessionReply.mock.calls[0][1])).not.toContain('ou_dispatcher_bot');
    });

    it('@mentions the same dispatcher at most once per 30 minutes in one session', async () => {
      const sessionReply = vi.fn(async () => 'om_failed_notice');
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs();
      ds.adoptedFrom = undefined;
      const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js') as any;
      for (const turnId of ['om_dispatch_a', 'om_dispatch_b']) {
        seedRequester(ds, turnId, 'ou_dispatcher_bot', true);
        deliver(ds, failedTurn(turnId), 'tag', 0);
        await vi.advanceTimersByTimeAsync(10);
      }
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      seedRequester(ds, 'om_dispatch_c', 'ou_dispatcher_bot', true);
      deliver(ds, failedTurn('om_dispatch_c'), 'tag', 0);
      await vi.advanceTimersByTimeAsync(10);

      const perCard = sessionReply.mock.calls.map(call => mentions(call[1]).includes('ou_dispatcher_bot'));
      expect(perCard).toEqual([true, false, true]);
      // The admin is still told about every failure.
      expect(sessionReply.mock.calls.every(call => mentions(call[1]).includes('ou_admin_human'))).toBe(true);
    });

    it('a failure card that never got a message id does not consume the cooldown', async () => {
      // Turn a's card is rejected on every attempt; turn b inside the same
      // 30-minute window must still wake the dispatcher.
      const sessionReply = vi.fn(async (...args: unknown[]) => {
        if (args[4] === 'om_dispatch_lost') throw new Error('lark 500');
        return 'om_failed_notice';
      });
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs();
      ds.adoptedFrom = undefined;
      const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js') as any;
      seedRequester(ds, 'om_dispatch_lost', 'ou_dispatcher_bot', true);
      deliver(ds, failedTurn('om_dispatch_lost'), 'tag', 0);
      await vi.advanceTimersByTimeAsync(60_000);
      const lostCalls = sessionReply.mock.calls.length;
      expect(lostCalls).toBeGreaterThan(0);

      seedRequester(ds, 'om_dispatch_next', 'ou_dispatcher_bot', true);
      deliver(ds, failedTurn('om_dispatch_next'), 'tag', 0);
      await vi.advanceTimersByTimeAsync(10);
      const next = sessionReply.mock.calls.slice(lostCalls).find(call => call[4] === 'om_dispatch_next');
      expect(next).toBeDefined();
      expect(mentions(next![1])).toContain('ou_dispatcher_bot');
    });

    it('serializes overlapping failed turns so only the first card wakes the dispatcher', async () => {
      const pending: Array<{ turnId: string; card: string; resolve: (messageId: string) => void }> = [];
      const sessionReply = vi.fn(async (...args: unknown[]) => await new Promise<string>(resolve => {
        pending.push({ turnId: String(args[4]), card: String(args[1]), resolve });
      }));
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs();
      ds.adoptedFrom = undefined;
      const { __testOnly_setupWorkerHandlers: setup } = await import('../src/core/worker-pool.js') as any;
      setup(ds, ds.worker);
      seedRequester(ds, 'om_overlap_a', 'ou_dispatcher_bot', true);
      seedRequester(ds, 'om_overlap_b', 'ou_dispatcher_bot', true);

      ds.worker!.emit('message', { ...failedTurn('om_overlap_a'), sessionId: ds.session.sessionId });
      await vi.waitFor(() => expect(pending.map(call => call.turnId)).toEqual(['om_overlap_a']));

      // The second failure arrives while the first provider send is unresolved.
      ds.worker!.emit('message', { ...failedTurn('om_overlap_b'), sessionId: ds.session.sessionId });
      await vi.advanceTimersByTimeAsync(20);
      expect(pending.map(call => call.turnId)).toEqual(['om_overlap_a']);

      pending[0]!.resolve('om_overlap_a_sent');
      await vi.waitFor(() => expect(pending.map(call => call.turnId)).toEqual(['om_overlap_a', 'om_overlap_b']));
      expect(mentions(pending[0]!.card)).toContain('ou_dispatcher_bot');
      expect(mentions(pending[1]!.card)).not.toContain('ou_dispatcher_bot');
      expect(mentions(pending[1]!.card)).toContain('ou_admin_human');
      pending[1]!.resolve('om_overlap_b_sent');
      await vi.advanceTimersByTimeAsync(20);
    });

    it('releases dispatcher ownership after terminal failure so a waiting turn can still wake', async () => {
      let rejectFirst!: (error: Error) => void;
      let firstAttempt = true;
      const sessionReply = vi.fn(async (...args: unknown[]) => {
        if (args[4] === 'om_overlap_lost') {
          if (firstAttempt) {
            firstAttempt = false;
            return new Promise<string>((_resolve, reject) => { rejectFirst = reject; });
          }
          throw new Error('lark 500');
        }
        return 'om_waiting_sent';
      });
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs();
      ds.adoptedFrom = undefined;
      const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js') as any;
      const lostComplete = vi.fn();
      seedRequester(ds, 'om_overlap_lost', 'ou_dispatcher_bot', true);
      seedRequester(ds, 'om_overlap_waiting', 'ou_dispatcher_bot', true);
      deliver(ds, failedTurn('om_overlap_lost'), 'tag', 0, lostComplete);
      await vi.advanceTimersByTimeAsync(20);
      expect(sessionReply).toHaveBeenCalledOnce();

      deliver(ds, failedTurn('om_overlap_waiting'), 'tag', 0);
      await vi.advanceTimersByTimeAsync(20);
      expect(sessionReply.mock.calls.some(call => call[4] === 'om_overlap_waiting')).toBe(false);

      rejectFirst(new Error('lark 500'));
      await vi.advanceTimersByTimeAsync(60_000);
      const lostCalls = sessionReply.mock.calls.filter(call => call[4] === 'om_overlap_lost');
      expect(lostCalls).toHaveLength(3);
      // Retries of the original turn keep its ownership and original wakeup.
      expect(lostCalls.every(call => mentions(call[1]).includes('ou_dispatcher_bot'))).toBe(true);
      expect(lostComplete).toHaveBeenCalledExactlyOnceWith(false);
      const waiting = sessionReply.mock.calls.find(call => call[4] === 'om_overlap_waiting');
      expect(waiting).toBeDefined();
      expect(mentions(waiting![1])).toContain('ou_dispatcher_bot');
    });

    it('does not @mention the dispatcher inside a signed dispatch-report topic', async () => {
      vi.stubEnv('BOTMUX_CORE_ONLY', '1');
      const { createDispatchReportBinding, loadOrCreateDispatchReportBindingSecret } = await import('../src/core/dispatch-report-binding.js');
      const reportBinding = createDispatchReportBinding(loadOrCreateDispatchReportBindingSecret(config.session.dataDir), {
        dispatchRoot: 'om_root', targetLarkAppId: 'cli_orchestrator', targetSessionId: 'session-orchestrator',
        targetChatId: 'oc_orchestrator', targetScope: 'chat', sourceName: 'review', issuedAt: new Date().toISOString(),
      });
      writeFileSync(join(config.session.dataDir, 'orchestrate-dispatch.json'), JSON.stringify({ om_root: { reportBinding } }));
      try {
        const sessionReply = vi.fn(async () => 'om_failed_notice');
        initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
        const ds = makeDs();
        ds.adoptedFrom = undefined;
        seedRequester(ds, 'om_dispatch_bound', 'ou_dispatcher_bot', true);
        const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js') as any;
        deliver(ds, failedTurn('om_dispatch_bound'), 'tag', 0);
        await vi.advanceTimersByTimeAsync(10);
        expect(sessionReply).toHaveBeenCalledOnce();
        expect(mentions(sessionReply.mock.calls[0][1])).not.toContain('ou_dispatcher_bot');
        expect(mentions(sessionReply.mock.calls[0][1])).toContain('ou_admin_human');
      } finally {
        vi.unstubAllEnvs();
      }
    });
    it('dedupes the admin fallback when it targets the dispatching bot and never bypasses cooldown', async () => {
      vi.mocked(getOwnerOpenId).mockReturnValue('ou_dispatcher_bot');
      const sessionReply = vi.fn(async () => 'om_failed_notice');
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs();
      ds.adoptedFrom = undefined;
      const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js') as any;
      seedRequester(ds, 'om_dedup_1', 'ou_dispatcher_bot', true);
      deliver(ds, failedTurn('om_dedup_1'), 'tag', 0);
      await vi.advanceTimersByTimeAsync(10);
      const card1 = String(sessionReply.mock.calls[0][1]);
      expect(mentions(card1).filter(id => id === 'ou_dispatcher_bot')).toHaveLength(1);
      seedRequester(ds, 'om_dedup_2', 'ou_dispatcher_bot', true);
      deliver(ds, failedTurn('om_dedup_2'), 'tag', 0);
      await vi.advanceTimersByTimeAsync(10);
      const card2 = String(sessionReply.mock.calls[1][1]);
      expect(mentions(card2)).not.toContain('ou_dispatcher_bot');
    });

    const pureInput = (over: Partial<FailureDispatcherMentionInput> = {}): FailureDispatcherMentionInput => ({
      turnFailed: true,
      managedReceiver: false,
      reportInsteadOfAt: false,
      dispatchReportBound: false,
      requesterOpenId: 'ou_dispatcher',
      requesterEvidence: 'bot',
      selfBotOpenId: 'ou_self',
      sessionId: 'sess-1',
      turnId: 'turn-1',
      nowMs: 1_000_000,
      ...over,
    });

    it('pure decision rejects every non-wake condition and only accepts an ou_ bot id', () => {
      expect(decideFailureDispatcherMention(pureInput({ turnFailed: false }))).toBeUndefined();
      expect(decideFailureDispatcherMention(pureInput({ managedReceiver: true }))).toBeUndefined();
      expect(decideFailureDispatcherMention(pureInput({ reportInsteadOfAt: true }))).toBeUndefined();
      expect(decideFailureDispatcherMention(pureInput({ dispatchReportBound: true }))).toBeUndefined();
      expect(decideFailureDispatcherMention(pureInput({ requesterEvidence: 'human' }))).toBeUndefined();
      expect(decideFailureDispatcherMention(pureInput({ requesterEvidence: 'unknown' }))).toBeUndefined();
      expect(decideFailureDispatcherMention(pureInput({ requesterOpenId: undefined }))).toBeUndefined();
      expect(decideFailureDispatcherMention(pureInput({ requesterOpenId: 'on_unionid_xyz' }))).toBeUndefined();
      expect(decideFailureDispatcherMention(pureInput({ requesterOpenId: 'ou_self', selfBotOpenId: 'ou_self' }))).toBeUndefined();
      expect(decideFailureDispatcherMention(pureInput())).toBe('ou_dispatcher');
    });

    it('pure cooldown reuses the id for the same turn, suppresses other turns, expires at the boundary', () => {
      const t0 = 1_000_000;
      expect(decideFailureDispatcherMention(pureInput({ nowMs: t0, turnId: 'A' }))).toBe('ou_dispatcher');
      recordFailureDispatcherMention('sess-1', 'ou_dispatcher', 'A', t0);
      // Same-turn delivery retry reuses the id; the record does not refresh the window.
      expect(decideFailureDispatcherMention(pureInput({ nowMs: t0 + 5_000, turnId: 'A' }))).toBe('ou_dispatcher');
      expect(decideFailureDispatcherMention(pureInput({ nowMs: t0 + 1_000, turnId: 'B' }))).toBeUndefined();
      // A duplicate registration for the same turn (redelivery) must not push the window forward.
      recordFailureDispatcherMention('sess-1', 'ou_dispatcher', 'A', t0 + 100_000);
      // Strict `<` window measured from the FIRST record: at exactly the cooldown length it expires.
      expect(decideFailureDispatcherMention(pureInput({ nowMs: t0 + FAILURE_DISPATCHER_MENTION_COOLDOWN_MS, turnId: 'B' }))).toBe('ou_dispatcher');
    });

    it('pure cooldown keys are isolated by session and open id and expired entries are pruned', () => {
      recordFailureDispatcherMention('sess-1', 'ou_a', 'A', 0);
      recordFailureDispatcherMention('sess-1', 'ou_b', 'A', 0);
      expect(decideFailureDispatcherMention(pureInput({ sessionId: 'sess-2', requesterOpenId: 'ou_a', nowMs: 1_000, turnId: 'B' }))).toBe('ou_a');
      expect(decideFailureDispatcherMention(pureInput({ sessionId: 'sess-1', requesterOpenId: 'ou_b', nowMs: 1_000, turnId: 'B' }))).toBeUndefined();
      expect(decideFailureDispatcherMention(pureInput({ sessionId: 'sess-1', requesterOpenId: 'ou_a', nowMs: 1_000, turnId: 'B' }))).toBeUndefined();
      recordFailureDispatcherMention('sess-1', 'ou_c', 'C', FAILURE_DISPATCHER_MENTION_COOLDOWN_MS + 1);
      expect(decideFailureDispatcherMention(pureInput({
        sessionId: 'sess-1', requesterOpenId: 'ou_a',
        nowMs: FAILURE_DISPATCHER_MENTION_COOLDOWN_MS + 2, turnId: 'D',
      }))).toBe('ou_a');
    });
  });

  it('ordinary (non-failed) final_output never adds the admin fallback mention', async () => {
    vi.mocked(getOwnerOpenId).mockReturnValue('ou_admin_human');
    const sessionReply = vi.fn(async () => 'om_ok_answer');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);
    await vi.advanceTimersByTimeAsync(10);
    expect(String(sessionReply.mock.calls[0][1])).not.toContain('ou_admin_human');
  });

  it('uses the sending bot Lark brand for sidebar links in ordinary final_output cards', async () => {
    const { mergeDashboardConfig, invalidateGlobalConfigCache } = await import('../src/global-config.js');
    const { sidebarWebUrlAppLink } = await import('../src/im/lark/lark-hosts.js');
    const target = 'https://code.example.com/pr/9';
    vi.mocked(getBot).mockReturnValue({
      config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code', brand: 'lark' },
      resolvedAllowedUsers: [], botOpenId: 'ou_bot', botName: 'TestBot',
    } as any);
    vi.mocked(getBotBrand).mockReturnValue('lark');
    mergeDashboardConfig({ sidebarLinkDomains: ['code.example.com'] });
    invalidateGlobalConfigCache();
    try {
      const sessionReply = vi.fn(async () => 'om_lark_sidebar');
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs();
      const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
      __testOnly_deliverFinalOutput(ds, { ...finalOutputMsg(), content: `See [PR #9](${target})` }, 'tag', 0);
      await vi.advanceTimersByTimeAsync(10);
      await vi.waitFor(() => expect(sessionReply).toHaveBeenCalled());
      const card = String(sessionReply.mock.calls[0][1]);
      expect(card).toContain(sidebarWebUrlAppLink(target, 'lark'));
      expect(card).not.toContain('applink.feishu.cn');
    } finally {
      mergeDashboardConfig({ sidebarLinkDomains: undefined });
      invalidateGlobalConfigCache();
      vi.mocked(getBotBrand).mockReset();
    }
  });

  it.each(['claude-code', 'codex'])('adds an independent Oncall button on the %s final delivery path', async cliId => {
    vi.mocked(getBot).mockReturnValue({
      config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId, oncallGroup: { enabled: true, chatIds: ['oc_chat'] } },
      resolvedAllowedUsers: [], botOpenId: 'ou_bot', botName: 'TestBot',
    } as any);
    const sessionReply = vi.fn(async () => 'om_oncall_answer');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    ds.session.ownerOpenId = 'ou_different_owner';
    ds.session.cliId = cliId as any;
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);
    await vi.advanceTimersByTimeAsync(10);
    expect(String(sessionReply.mock.calls[0][1])).toContain('oncall_group_create');
    expect(String(sessionReply.mock.calls[0][1])).not.toContain('botmux_feedback');
    const { OncallGroupStore } = await import('../src/services/oncall-group-store.js');
    expect(new OncallGroupStore(config.session.dataDir).findSource('app_test', 'om_oncall_answer')).toMatchObject({ chatId: 'oc_chat' });
    const { getSkillFeedbackStore } = await import('../src/services/skill-feedback-store.js');
    const delivery = await (await getSkillFeedbackStore(config.session.dataDir))
      .findDeliveryByPlatformMessage('lark', ds.larkAppId, 'om_oncall_answer');
    expect(delivery).toMatchObject({ cardMode: 'card' });
    expect(delivery?.policy).toBeUndefined();
    expect(delivery?.baseCard).toBeUndefined();
  });

  it('records a feedback Delivery only after the canonical final_output send returns its platform message id', async () => {
    vi.mocked(getBot).mockReturnValue({
      config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code', feedback: { enabled: true } },
      resolvedAllowedUsers: [], botOpenId: 'ou_bot', botName: 'TestBot',
    } as any);
    const sessionReply = vi.fn(async () => 'om_feedback_answer');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    ds.session.ownerOpenId = 'ou_requester';
    ds.feedbackPolicy = normalizeFeedbackPolicy({ enabled: true });
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    const { getSkillFeedbackStore } = await import('../src/services/skill-feedback-store.js');

    __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);
    const feedbackStore = await getSkillFeedbackStore(config.session.dataDir);
    expect(await feedbackStore.findDeliveryByPlatformMessage('lark', ds.larkAppId, 'om_feedback_answer')).toBeUndefined();
    await vi.advanceTimersByTimeAsync(10);

    await vi.waitFor(async () => {
      expect(await feedbackStore.findDeliveryByPlatformMessage('lark', ds.larkAppId, 'om_feedback_answer')).toMatchObject({
        platformMessageId: 'om_feedback_answer',
        policy: expect.objectContaining({ enabled: true }),
        baseCard: expect.objectContaining({ schema: '2.0' }),
      });
    });
  });

  it('degrades footer feedback through daemon final_output when capability checking fails', async () => {
    const sessionReply = vi.fn(async () => 'om_footer_capability');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    ds.session.ownerOpenId = 'ou_requester';
    ds.feedbackPolicy = normalizeFeedbackPolicy({ enabled: true, buttonPlacement: 'footer', buttonVariant: 'plain' });
    mkdirSync(join(config.session.dataDir, 'botmux-feedback.sqlite'));
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;

    __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);
    await vi.advanceTimersByTimeAsync(10);
    await vi.waitFor(() => expect(sessionReply).toHaveBeenCalled());
    const card = JSON.parse(String(sessionReply.mock.calls[0][1]));
    const feedback = card.body.elements.find((element: any) => element.element_id === 'botmux_feedback');
    expect(feedback).toBeDefined();
    expect(feedback.columns[0].elements[0].tag).toBe('button');
    expect(feedback.columns[0].elements[0].size).toBeUndefined();
  });

  it('uses the worker-start feedback policy snapshot after live config is disabled', async () => {
    const sessionReply = vi.fn(async () => 'om_snapshot_feedback');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    ds.session.ownerOpenId = 'ou_requester';
    ds.feedbackPolicy = normalizeFeedbackPolicy({ enabled: true });
    // Simulate an admin disabling feedback while this worker/session remains alive.
    vi.mocked(getBot).mockReturnValue({
      config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code' },
      resolvedAllowedUsers: [], botOpenId: 'ou_bot', botName: 'TestBot',
    } as any);
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;

    __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);
    await vi.advanceTimersByTimeAsync(10);

    expect(String((sessionReply as any).mock.calls[0][1])).toContain('botmux_feedback');
  });

  it('keeps feedback disabled for a worker whose startup snapshot was disabled', async () => {
    vi.mocked(getBot).mockReturnValue({
      config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code', feedback: { enabled: true } },
      resolvedAllowedUsers: [], botOpenId: 'ou_bot', botName: 'TestBot',
    } as any);
    const sessionReply = vi.fn(async () => 'om_disabled_snapshot');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    ds.session.ownerOpenId = 'ou_requester';
    ds.feedbackPolicy = undefined;
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;

    __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);
    await vi.advanceTimersByTimeAsync(10);

    expect(String((sessionReply as any).mock.calls[0][1])).not.toContain('botmux_feedback');
  });

  it('does not render feedback when no requester identity can be proven', async () => {
    vi.mocked(getBot).mockReturnValue({
      config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code', feedback: { enabled: true } },
      resolvedAllowedUsers: [], botOpenId: 'ou_bot', botName: 'TestBot',
    } as any);
    const sessionReply = vi.fn(async () => 'om_no_requester_feedback');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);
    await vi.advanceTimersByTimeAsync(10);
    expect(String(sessionReply.mock.calls[0][1])).not.toContain('botmux_feedback');
  });

  it('renders everyone feedback for an ownerless final output', async () => {
    const sessionReply = vi.fn(async () => 'om_everyone_feedback');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    ds.feedbackPolicy = normalizeFeedbackPolicy({ enabled: true, audience: 'everyone' });
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    const { getSkillFeedbackStore } = await import('../src/services/skill-feedback-store.js');

    __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);
    await vi.advanceTimersByTimeAsync(10);

    expect(String(sessionReply.mock.calls[0][1])).toContain('botmux_feedback');
    expect(await (await getSkillFeedbackStore(config.session.dataDir))
      .findDeliveryByPlatformMessage('lark', ds.larkAppId, 'om_everyone_feedback'))
      .toMatchObject({ policy: { audience: 'everyone', reviewers: [] } });
  });

  it('resolves an email reviewer before rendering and freezes only the open_id', async () => {
    resolveAllowedUsersWithMapMock.mockResolvedValue({
      resolved: ['ou_email_reviewer'],
      map: new Map([['reviewer@example.com', 'ou_email_reviewer']]),
      entryStatus: new Map([['reviewer@example.com', 'resolved' as const]]),
    });
    const sessionReply = vi.fn(async () => 'om_email_feedback');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    ds.feedbackPolicy = normalizeFeedbackPolicy({
      enabled: true,
      audience: 'reviewers',
      reviewers: ['reviewer@example.com'],
    });
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    const { getSkillFeedbackStore } = await import('../src/services/skill-feedback-store.js');

    __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);
    await vi.advanceTimersByTimeAsync(10);

    expect(resolveAllowedUsersWithMapMock).toHaveBeenCalledWith('app_test', ['reviewer@example.com']);
    expect(String(sessionReply.mock.calls[0][1])).toContain('botmux_feedback');
    const delivery = await (await getSkillFeedbackStore(config.session.dataDir))
      .findDeliveryByPlatformMessage('lark', ds.larkAppId, 'om_email_feedback');
    expect(delivery?.policy?.reviewers).toEqual(['ou_email_reviewer']);
    expect(JSON.stringify(delivery?.policy)).not.toContain('reviewer@example.com');
  });

  it('renders a fail-closed reviewers card when every email is unresolved', async () => {
    resolveAllowedUsersWithMapMock.mockResolvedValue({
      resolved: [],
      map: new Map(),
      entryStatus: new Map([['ghost@example.com', 'definitive' as const]]),
    });
    const sessionReply = vi.fn(async () => 'om_unresolved_feedback');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    ds.feedbackPolicy = normalizeFeedbackPolicy({
      enabled: true,
      audience: 'reviewers',
      reviewers: ['ghost@example.com'],
    });
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;

    __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);
    await vi.advanceTimersByTimeAsync(10);

    expect(String(sessionReply.mock.calls[0][1])).toContain('botmux_feedback');
  });

  it('reuses the last-known-good reviewer id when contact resolution transiently fails', async () => {
    // Seed a warm cache from a prior healthy send of the same reviewer list.
    const { writeFeedbackReviewersCache } = await import('../src/utils/feedback-reviewers-cache.js');
    writeFeedbackReviewersCache(config.session.dataDir, 'app_test', {
      map: new Map([['oncall@example.com', 'ou_oncall_cached']]),
      retainKeys: ['oncall@example.com'],
    });
    // The contact API now blips: every email staged transient with an empty map.
    resolveAllowedUsersWithMapMock.mockResolvedValue({
      resolved: [],
      map: new Map(),
      errored: true,
      entryStatus: new Map([['oncall@example.com', 'transient' as const]]),
    });
    const sessionReply = vi.fn(async () => 'om_transient_feedback');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    ds.feedbackPolicy = normalizeFeedbackPolicy({
      enabled: true,
      audience: 'reviewers',
      reviewers: ['oncall@example.com'],
    });
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    const { getSkillFeedbackStore } = await import('../src/services/skill-feedback-store.js');

    __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);
    await vi.advanceTimersByTimeAsync(10);

    // The card still ships (control visible) and the snapshot keeps the cached
    // id, so the configured real reviewer is not rejected.
    expect(String(sessionReply.mock.calls[0][1])).toContain('botmux_feedback');
    const delivery = await (await getSkillFeedbackStore(config.session.dataDir))
      .findDeliveryByPlatformMessage('lark', ds.larkAppId, 'om_transient_feedback');
    expect(delivery?.policy?.reviewers).toEqual(['ou_oncall_cached']);
  });

  it('drops the feedback control on a cold-cache transient failure instead of shipping an empty snapshot', async () => {
    resolveAllowedUsersWithMapMock.mockResolvedValue({
      resolved: [],
      map: new Map(),
      errored: true,
      entryStatus: new Map([['oncall@example.com', 'transient' as const]]),
    });
    const sessionReply = vi.fn(async () => 'om_cold_transient_feedback');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    ds.feedbackPolicy = normalizeFeedbackPolicy({
      enabled: true,
      audience: 'reviewers',
      reviewers: ['oncall@example.com'],
    });
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;

    __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);
    await vi.advanceTimersByTimeAsync(10);

    expect(String(sessionReply.mock.calls[0][1])).not.toContain('botmux_feedback');
  });

  it('renders a fail-closed reviewers card when no reviewers are configured', async () => {
    const sessionReply = vi.fn(async () => 'om_empty_reviewers_feedback');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    ds.feedbackPolicy = normalizeFeedbackPolicy({ enabled: true, audience: 'reviewers' });
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    const { getSkillFeedbackStore } = await import('../src/services/skill-feedback-store.js');

    __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);
    await vi.advanceTimersByTimeAsync(10);

    expect(String(sessionReply.mock.calls[0][1])).toContain('botmux_feedback');
    expect(await (await getSkillFeedbackStore(config.session.dataDir))
      .findDeliveryByPlatformMessage('lark', ds.larkAppId, 'om_empty_reviewers_feedback'))
      .toMatchObject({ policy: { audience: 'reviewers', reviewers: [] } });
  });

  it('keeps feedback disabled by default but still records the turn-completion delivery', async () => {
    const sessionReply = vi.fn(async () => 'om_plain_answer');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);
    await vi.advanceTimersByTimeAsync(10);
    // No feedback control on the card itself.
    expect(String(sessionReply.mock.calls[0][1])).not.toContain('botmux_feedback');
    // But the delivery is still recorded so a later turn_terminal correlates to
    // a turn.completed event — feedback is independent of completion bookkeeping.
    const { getSkillFeedbackStore } = await import('../src/services/skill-feedback-store.js');
    const delivery = await (await getSkillFeedbackStore(config.session.dataDir))
      .findDeliveryByPlatformMessage('lark', ds.larkAppId, 'om_plain_answer');
    expect(delivery).toMatchObject({ cardMode: 'card' });
    expect(delivery?.policy).toBeUndefined();
    expect(delivery?.baseCard).toBeUndefined();
  });

  it('keeps feedback controls on ordinary local-turn output', async () => {
    vi.mocked(getBot).mockReturnValue({
      config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code', feedback: { enabled: true } },
      resolvedAllowedUsers: [], botOpenId: 'ou_bot', botName: 'TestBot',
    } as any);
    const sessionReply = vi.fn(async () => 'om_local_feedback');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    ds.session.ownerOpenId = 'ou_requester';
    ds.feedbackPolicy = normalizeFeedbackPolicy({ enabled: true });
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    __testOnly_deliverFinalOutput(ds, { ...finalOutputMsg(), kind: 'local-turn', userText: 'question' }, 'tag', 0);
    await vi.advanceTimersByTimeAsync(10);
    expect(String(sessionReply.mock.calls[0][1])).toContain('botmux_feedback');
  });

  it('keeps the terminal-local title for a traditional adopted local turn', async () => {
    const sessionReply = vi.fn(async () => 'om_terminal_local_turn');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;

    __testOnly_deliverFinalOutput(ds, { ...finalOutputMsg(), kind: 'local-turn', userText: 'question' }, 'tag', 0);
    await vi.advanceTimersByTimeAsync(10);

    expect(String(sessionReply.mock.calls[0][1])).toContain('终端本地对话（在 adopted pane 中直接输入，已同步至飞书）');
    expect(String(sessionReply.mock.calls[0][1])).not.toContain('Codex App 共享对话');
  });

  it('labels a Codex App shared local turn without calling it an adopted pane', async () => {
    const sessionReply = vi.fn(async () => 'om_codex_app_shared_turn');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    ds.session.existingAppServerEndpoint = 'unix:///tmp/codex-app-server.sock';
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;

    __testOnly_deliverFinalOutput(ds, { ...finalOutputMsg(), kind: 'local-turn', userText: 'question' }, 'tag', 0);
    await vi.advanceTimersByTimeAsync(10);

    expect(String(sessionReply.mock.calls[0][1])).toContain('Codex App 共享对话（已同步至飞书）');
    expect(String(sessionReply.mock.calls[0][1])).not.toContain('在 adopted pane 中直接输入');
  });

  // ─── transcript 模式：最终回复卡投递成功后给本轮打「已完成」标签 ──────────
  // replyDelivery=transcript 时最终回复由这条 bridge fallback 主投递；成功后
  // ds.completedIdleTurnId 记住该轮，idle 卡头改「已完成」。send 模式（显式配置或
  // CLI 不支持转写）必须一个字节都不变。
  describe('transcript replyDelivery → completedIdleTurnId', () => {
    function armTranscript(): ReturnType<typeof vi.fn> {
      vi.mocked(resolveReplyDelivery).mockReturnValue('transcript');
      const sessionReply = vi.fn(async () => 'om_reply');
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      return sessionReply;
    }

    it('carries the exact native author into final publication and omits it after an epoch change', async () => {
      const sessionReply = armTranscript();
      const ds = makeDs();
      ds.session.cliId = 'claude-code';
      ds.session.cliSessionId = 'native_final';
      ds.session.workerGeneration = 1;
      const binding = { appId: ds.larkAppId, chatId: ds.chatId, sessionId: ds.session.sessionId, turnId: 'turn-1', workerGeneration: 1,
        epoch: groupContextEpoch(ds.session.sessionId, ds.session.cliSessionId, ds.session.cliId, 'turn-1') };
      writePreparedGroupContext({ ...binding, createdAt: Date.now(), body: '', includedSeqs: [], throughSeq: 0, incomplete: false }, config.session.dataDir);
      bindGroupContextDelivery(binding, config.session.dataDir);
      const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
      __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);
      await vi.advanceTimersByTimeAsync(10);
      expect(sessionReply.mock.calls[0]?.[5]?.groupContextAuthorOrigin).toEqual(binding);
      sessionReply.mockClear();
      ds.session.cliSessionId = 'replacement_native';
      __testOnly_deliverFinalOutput(ds, { ...finalOutputMsg(), assistantMsgUuid: 'second-final' }, 'tag', 0);
      await vi.advanceTimersByTimeAsync(10);
      expect(sessionReply.mock.calls[0]?.[5]?.groupContextAuthorOrigin).toBeUndefined();
    });

    it('marks the turn only AFTER the canonical send succeeds', async () => {
      const sessionReply = armTranscript();
      const ds = makeDs();
      const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
      __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);
      // Nothing is marked before the (0ms-deferred) send settles.
      expect(ds.completedIdleTurnId).toBeUndefined();
      await vi.advanceTimersByTimeAsync(10);
      expect(sessionReply).toHaveBeenCalledTimes(1);
      expect(ds.lastBridgeEmittedUuid).toBe(SCOPED_DEDUPE_KEY);
      expect(ds.completedIdleTurnId).toBe('turn-1');
    });

    it('a failed send leaves the turn unmarked (retry still pending)', async () => {
      vi.mocked(resolveReplyDelivery).mockReturnValue('transcript');
      const sessionReply = vi.fn(async () => { throw new Error('lark 500'); });
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs();
      const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
      __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);
      await vi.advanceTimersByTimeAsync(10);
      expect(sessionReply).toHaveBeenCalledTimes(1);
      expect(ds.completedIdleTurnId).toBeUndefined();
    });

    it('unconfigured replyDelivery on claude-code = send by default → does NOT mark the turn', async () => {
      // 缺省不随 CLI 翻转：没显式配 transcript 就是 send，走不到 completedIdleTurnId。
      vi.mocked(resolveReplyDelivery).mockReturnValue(undefined);
      const sessionReply = vi.fn(async () => 'om_reply');
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs();
      const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
      __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);
      await vi.advanceTimersByTimeAsync(10);
      expect(sessionReply).toHaveBeenCalledTimes(1);
      expect(ds.completedIdleTurnId).toBeUndefined();
    });

    it('explicit send mode never sets completedIdleTurnId', async () => {
      vi.mocked(resolveReplyDelivery).mockReturnValue('send');
      const sessionReply = vi.fn(async () => 'om_reply');
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs();
      const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
      __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);
      await vi.advanceTimersByTimeAsync(10);
      expect(sessionReply).toHaveBeenCalledTimes(1);
      expect(ds.completedIdleTurnId).toBeUndefined();
    });

    it('stale lineage (a newer turn already opened) does not relabel the live card', async () => {
      armTranscript();
      const ds = makeDs();
      // Type-ahead: turn-2 was admitted while turn-1 was still running.
      ds.currentTurnId = 'turn-2';
      const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
      __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);
      await vi.advanceTimersByTimeAsync(10);
      expect(ds.lastBridgeEmittedUuid).toBe(SCOPED_DEDUPE_KEY);
      expect(ds.completedIdleTurnId).toBeUndefined();
    });

    it('known matching lineage still marks the turn', async () => {
      armTranscript();
      const ds = makeDs();
      ds.currentTurnId = 'turn-1';
      const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
      __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);
      await vi.advanceTimersByTimeAsync(10);
      expect(ds.completedIdleTurnId).toBe('turn-1');
    });

    it("kind 'local-turn' (terminal-local sync) never marks the turn", async () => {
      const sessionReply = armTranscript();
      const ds = makeDs();
      const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
      __testOnly_deliverFinalOutput(ds, { ...finalOutputMsg(), kind: 'local-turn', userText: 'question' }, 'tag', 0);
      await vi.advanceTimersByTimeAsync(10);
      expect(sessionReply).toHaveBeenCalledTimes(1);
      expect(ds.completedIdleTurnId).toBeUndefined();
    });

    it('a card already settled to idle is re-patched immediately with the completed label', async () => {
      armTranscript();
      const ds = makeDs();
      ds.workerReady = true;
      ds.streamCardId = 'om_card';
      ds.lastScreenStatus = 'idle';
      const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
      __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);
      await vi.advanceTimersByTimeAsync(10);
      expect(ds.completedIdleTurnId).toBe('turn-1');
      // idle label is the 20th positional arg of buildStreamingCard.
      const calls = vi.mocked(buildStreamingCard).mock.calls;
      expect(calls.some(c => c[19] === 'completed')).toBe(true);
    });

    it('a card still working is NOT patched; the label rides the next status edge', async () => {
      armTranscript();
      const ds = makeDs();
      ds.workerReady = true;
      ds.streamCardId = 'om_card';
      ds.lastScreenStatus = 'working';
      const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
      __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);
      await vi.advanceTimersByTimeAsync(10);
      expect(ds.completedIdleTurnId).toBe('turn-1');
      const calls = vi.mocked(buildStreamingCard).mock.calls;
      expect(calls.some(c => c[19] === 'completed')).toBe(false);
    });
  });

  it('routes synthetic Codex App identities through their frozen reply turn and uses dispatch-stable Lark UUIDs', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;

    __testOnly_deliverFinalOutput(ds, {
      type: 'final_output',
      sessionId: ds.session.sessionId,
      content: 'scheduled answer one',
      lastUuid: 'synthetic-1',
      turnId: 'codex-app-dispatch-synthetic-1',
      replyTurnId: 'om_shared_route',
      codexAppSettlement: {
        requestId: 'request-1', generation: 'generation-1', seq: 1, dispatchId: 'dispatch-1',
      },
    }, 'tag', 0);
    __testOnly_deliverFinalOutput(ds, {
      type: 'final_output',
      sessionId: ds.session.sessionId,
      content: 'scheduled answer two',
      lastUuid: 'synthetic-2',
      turnId: 'codex-app-dispatch-synthetic-2',
      replyTurnId: 'om_shared_route',
      codexAppSettlement: {
        requestId: 'request-2', generation: 'generation-1', seq: 2, dispatchId: 'dispatch-2',
      },
    }, 'tag', 0);
    await vi.advanceTimersByTimeAsync(10);

    expect(sessionReply).toHaveBeenCalledTimes(2);
    expect(sessionReply.mock.calls.map(call => call[4])).toEqual([
      'om_shared_route',
      'om_shared_route',
    ]);
    expect(sessionReply.mock.calls.map(call => call[5]?.uuid)).toEqual([
      'ca_dispatch-1',
      'ca_dispatch-2',
    ]);
    expect(sessionReply.mock.calls[0][5]).not.toHaveProperty('suppressHook');
  });

  it.each([
    ['antigravity', 'antigravity_btw_result', false],
    ['antigravity', 'antigravity_btw_result', true],
    ['codex-app', 'codex_app_btw_result', false],
    ['codex-app', 'codex_app_btw_result', true],
  ] as const)('posts a %s side answer (%s, long question: %s) below its own command with a stable Lark dedupe key', async (cliId, type, longQuestion) => {
    const sessionReply = vi.fn(async () => 'om_side_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.scope = 'chat';
    ds.session.scope = 'chat';
    ds.session.cliId = cliId;
    ds.session.cliSessionId = 'native-current';
    __testOnly_setupWorkerHandlers(ds, ds.worker!);
    const messageId = 'om_0123456789abcdef0123456789abcdef';
    const result = {
      type, messageId, nativeSessionId: 'native-current',
      question: 'What is `status`?' + (longQuestion ? ` ${'Include the context. '.repeat(110).trim()}` : ''),
      answer: 'QA-42 [See the archive](https://example.com/archive.zip)',
    } as const;
    if (cliId === 'codex-app') {
      ds.worker!.emit('message', { ...result, nativeSessionId: 'native-replaced', answer: 'Stale answer' });
    }
    ds.worker!.emit('message', { type, messageId, nativeSessionId: 'native-current', question: result.question, reason: 'busy' });
    ds.worker!.emit('message', result);
    ds.worker!.emit('message', result);
    await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledTimes(3));
    const [status, ...replies] = sessionReply.mock.calls as unknown as [string, string, string, string, string, { replyTarget: unknown; uuid: string }][];
    expect(status[2]).toBe('text');
    expect(status[5].replyTarget).toEqual({ mode: 'thread', rootMessageId: messageId });
    expect(status[5].uuid).toMatch(/^[A-Za-z0-9_-]{1,50}$/);
    expect(status[5].uuid).not.toBe(replies[0][5].uuid);
    for (const call of replies) {
      const card = JSON.parse(call[1]);
      expect(card.config.width_mode).toBe('default');
      const [title, answer] = card.body.elements;
      if (longQuestion) {
        expect(title).toMatchObject({
          tag: 'collapsible_panel',
          expanded: false,
          header: { title: { tag: 'plain_text', content: expect.stringMatching(/What is `status`\?.*…$/) } },
          elements: [{ tag: 'div', text: { tag: 'plain_text', content: result.question } }],
        });
      } else {
        expect(title).toMatchObject({ tag: 'column_set', background_style: 'turquoise-50' });
        expect(title.columns).toHaveLength(1);
        expect(title.columns[0].elements[0].text).toMatchObject({
          tag: 'plain_text', content: expect.stringContaining(result.question), lines: 1,
        });
      }
      expect(answer).toMatchObject({ tag: 'markdown', content: result.answer });
      expect(call[5].replyTarget).toEqual({ mode: 'thread', rootMessageId: messageId });
      expect(call[5].uuid).toMatch(/^[A-Za-z0-9_-]{1,50}$/);
    }
    expect(replies[1][5].uuid).toBe(replies[0][5].uuid);
  });

  it('delivers a stale-native Codex negative receipt but still drops a same-shape stale answer', () => {
    const sessionReply = vi.fn(async () => 'om_side_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.scope = 'chat';
    ds.session.scope = 'chat';
    ds.session.cliId = 'codex-app';
    // The native session moved from N1 (the /btw command target) to N2 before
    // the worker's contract-rejection receipt arrived.
    ds.session.cliSessionId = 'native-new';
    __testOnly_setupWorkerHandlers(ds, ds.worker!);
    const messageId = 'om_0123456789abcdef0123456789abcdef';

    // A model-content-free negative receipt echoing the old native session must
    // still reach the command's thread; the handler delivers it synchronously.
    ds.worker!.emit('message', {
      type: 'codex_app_btw_result', messageId, nativeSessionId: 'native-old',
      question: 'What is the label?', reason: 'unavailable',
    });
    expect(sessionReply).toHaveBeenCalledTimes(1);
    const [, content, msgType, , , options] = sessionReply.mock.calls[0] as unknown as [
      string, string, string, string, string, { replyTarget: { mode: string; rootMessageId: string }; uuid: string },
    ];
    expect(msgType).toBe('text');
    expect(content.length).toBeGreaterThan(0);
    expect(options.replyTarget).toEqual({ mode: 'thread', rootMessageId: messageId });
    expect(options.uuid).toMatch(/^[A-Za-z0-9_-]{1,50}$/);
    expect(settleCodexAppBtwQuotaMock).toHaveBeenCalledWith(ds.larkAppId, messageId, 'released');

    // A same-shape message carrying model content from the old native session
    // is a stale answer and the strict native correlation still drops it.
    ds.worker!.emit('message', {
      type: 'codex_app_btw_result', messageId, nativeSessionId: 'native-old',
      question: 'What is the label?', answer: 'Stale old-session answer',
    });
    expect(sessionReply).toHaveBeenCalledTimes(1);
    // Accounting runs even though this stale model-bearing card is suppressed.
    expect(settleCodexAppBtwQuotaMock).toHaveBeenCalledWith(ds.larkAppId, messageId, 'answered');

    const unconfirmedMessageId = 'om_1123456789abcdef0123456789abcdef';
    ds.worker!.emit('message', {
      type: 'codex_app_btw_result', messageId: unconfirmedMessageId, nativeSessionId: 'native-new',
      question: 'What is the label?', reason: 'unconfirmed',
    });
    expect(sessionReply).toHaveBeenCalledTimes(2);
    expect(settleCodexAppBtwQuotaMock).toHaveBeenCalledWith(ds.larkAppId, unconfirmedMessageId, 'answered');
  });

  it('routes sequential Codex App settlements through each ledger-frozen shared-chat root', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.scope = 'chat';
    ds.session.scope = 'chat';
    ds.session.cliId = 'codex-app';
    ds.currentReplyTarget = {
      rootMessageId: 'om_topic_b', turnId: 'turn-b', updatedAt: new Date().toISOString(),
    };
    ds.session.currentReplyTarget = ds.currentReplyTarget;
    ds.session.codexAppDispatchLedger = [
      {
        dispatchId: 'dispatch-a', turnId: 'turn-a', state: 'prepared', content: 'A',
        replyTarget: { mode: 'thread', rootMessageId: 'om_topic_a' },
      },
      {
        dispatchId: 'dispatch-b', turnId: 'turn-b', state: 'accepted', content: 'B',
        replyTarget: { mode: 'thread', rootMessageId: 'om_topic_b' },
      },
    ];
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', {
      type: 'final_output', sessionId: ds.session.sessionId,
      content: 'answer A', lastUuid: 'uuid-a', turnId: 'turn-a',
      codexAppSettlement: {
        requestId: 'settle-a', generation: 'generation-1', seq: 1, dispatchId: 'dispatch-a',
      },
    } satisfies Extract<WorkerToDaemon, { type: 'final_output' }>);
    await vi.advanceTimersByTimeAsync(10);
    await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledTimes(1));
    expect(sessionReply.mock.calls[0][5]?.replyTarget)
      .toEqual({ mode: 'thread', rootMessageId: 'om_topic_a' });
    await vi.waitFor(() => expect(ds.finalOutputDeliveriesInFlight?.size ?? 0).toBe(0));
    await vi.waitFor(() => expect(ds.session.codexAppDispatchLedger?.[0]?.dispatchId).toBe('dispatch-b'));

    (ds.worker as any).emit('message', {
      type: 'codex_app_dispatch_transition',
      sessionId: ds.session.sessionId,
      requestId: 'prepare-b',
      operation: 'submit',
      entries: [{ dispatchId: 'dispatch-b', turnId: 'turn-b' }],
    } satisfies Extract<WorkerToDaemon, { type: 'codex_app_dispatch_transition' }>);
    await vi.waitFor(() => expect(ds.session.codexAppDispatchLedger?.[0]?.state).toBe('prepared'));
    (ds.worker as any).emit('message', {
      type: 'final_output', sessionId: ds.session.sessionId,
      content: 'answer B', lastUuid: 'uuid-b', turnId: 'turn-b',
      codexAppSettlement: {
        requestId: 'settle-b', generation: 'generation-1', seq: 2, dispatchId: 'dispatch-b',
      },
    } satisfies Extract<WorkerToDaemon, { type: 'final_output' }>);
    await vi.advanceTimersByTimeAsync(10);
    await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledTimes(2));
    expect(sessionReply.mock.calls[1][5]?.replyTarget)
      .toEqual({ mode: 'thread', rootMessageId: 'om_topic_b' });
  });

  it.each([
    { imageRejected: false, fallbackTransientFail: false },
    { imageRejected: true, fallbackTransientFail: false },
    { imageRejected: false, fallbackTransientFail: true },
  ])('falls back to in-place plain text on 230099 card rejection without replay or blocking the next turn: %j', async ({ imageRejected, fallbackTransientFail }) => {
    const rejection = imageRejected
      ? new Error('Failed to reply message: ErrCode: 200570; card contains invalid image keys (code: 230099)')
      : { response: { status: 400, data: { code: 230099, msg: 'Invalid card schema' } } };
    const sessionReply = vi.fn().mockRejectedValueOnce(rejection);
    if (imageRejected) sessionReply.mockRejectedValueOnce(rejection);
    if (fallbackTransientFail) sessionReply.mockRejectedValueOnce(new Error('transient network timeout'));
    sessionReply.mockResolvedValue('om_reply');
    const closeSession = vi.fn();
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession });
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.session.cliId = 'codex-app';
    ds.session.codexAppDispatchLedger = [
      { dispatchId: 'dispatch-a', turnId: 'turn-a', state: 'prepared', content: 'A',
        replyTarget: { mode: 'thread', rootMessageId: 'om_topic_a' } },
      { dispatchId: 'dispatch-b', turnId: 'turn-b', state: 'accepted', content: 'B' },
    ];
    const worker = ds.worker as any;
    __testOnly_setupWorkerHandlers(ds, worker);
    const final = {
      type: 'final_output', sessionId: ds.session.sessionId,
      content: imageRejected ? 'Answer A. ![Preview](img_v3_rejected)' : 'Answer A.',
      lastUuid: 'uuid-a', turnId: 'turn-a',
      codexAppSettlement: {
        requestId: 'settle-a', generation: 'generation-1', seq: 1, dispatchId: 'dispatch-a',
      },
    } satisfies Extract<WorkerToDaemon, { type: 'final_output' }>;
    worker.emit('message', final);
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(ds.session.codexAppDispatchLedger).toHaveLength(1));
    const expectedCalls = (imageRejected ? 3 : 2) + (fallbackTransientFail ? 1 : 0);
    expect(sessionReply).toHaveBeenCalledTimes(expectedCalls);
    const fallbackCall = sessionReply.mock.calls.at(-1)!;
    expect(fallbackCall[2]).toBe('text');
    expect(fallbackCall[1]).toContain('Answer A.');
    expect(fallbackCall[5].replyTarget).toEqual({ mode: 'thread', rootMessageId: 'om_topic_a' });
    expect(fallbackCall[5].uuid).toMatch(/^c[fm]_[0-9a-f]{46}$/);
    expect(fallbackCall[5].uuid).not.toBe(sessionReply.mock.calls[0][5].uuid);
    if (fallbackTransientFail) {
      // Retry reuses the exact plain-text payload and UUID without re-trying the refused card.
      const priorAttempt = sessionReply.mock.calls.at(-2)!;
      expect(priorAttempt[2]).toBe('text');
      expect(priorAttempt[5].uuid).toBe(fallbackCall[5].uuid);
    }
    expect(ds.agentAttention).not.toMatchObject({ kind: 'blocked' });
    expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'codex_app_dispatch_persisted', requestId: 'settle-a', ok: true,
    }));
    expect(updateSessionMock).toHaveBeenCalled();

    worker.emit('message', { ...final, codexAppSettlement: { ...final.codexAppSettlement, requestId: 'replay-a' } });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sessionReply).toHaveBeenCalledTimes(expectedCalls);
    expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'codex_app_dispatch_persisted', requestId: 'replay-a', ok: true,
    }));

    worker.emit('message', {
      type: 'codex_app_dispatch_transition', sessionId: ds.session.sessionId,
      requestId: 'prepare-b', operation: 'submit', entries: [{ dispatchId: 'dispatch-b', turnId: 'turn-b' }],
    } satisfies Extract<WorkerToDaemon, { type: 'codex_app_dispatch_transition' }>);
    await vi.waitFor(() => expect(ds.session.codexAppDispatchLedger?.[0]?.state).toBe('prepared'));
    worker.emit('message', {
      ...final, content: 'Answer B.', turnId: 'turn-b', lastUuid: 'uuid-b',
      codexAppSettlement: { requestId: 'settle-b', generation: 'generation-1', seq: 2, dispatchId: 'dispatch-b' },
    } satisfies Extract<WorkerToDaemon, { type: 'final_output' }>);
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(ds.session.codexAppDispatchLedger).toHaveLength(0));
    expect(sessionReply).toHaveBeenCalledTimes(expectedCalls + 1);
    expect(sessionReply.mock.calls.at(-1)?.[1]).toContain('Answer B.');
    expect(closeSession).not.toHaveBeenCalled();
  });

  it.each([
    { noticeFails: false },
    { noticeFails: true },
  ])('settles permanent card+fallback rejection without replay or blocking the next turn: %j', async ({ noticeFails }) => {
    const rejection = { response: { status: 400, data: { code: 230099, msg: 'Invalid card schema' } } };
    const sessionReply = vi.fn()
      .mockRejectedValueOnce(rejection) // interactive card rejected
      .mockRejectedValueOnce(rejection); // plain-text fallback also permanently rejected
    if (noticeFails) sessionReply.mockRejectedValueOnce(new Error('notice unavailable'));
    sessionReply.mockResolvedValue('om_reply');
    const closeSession = vi.fn();
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession });
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.session.cliId = 'codex-app';
    ds.session.codexAppDispatchLedger = [
      { dispatchId: 'dispatch-a', turnId: 'turn-a', state: 'prepared', content: 'A',
        replyTarget: { mode: 'thread', rootMessageId: 'om_topic_a' } },
      { dispatchId: 'dispatch-b', turnId: 'turn-b', state: 'accepted', content: 'B' },
    ];
    const worker = ds.worker as any;
    __testOnly_setupWorkerHandlers(ds, worker);
    const final = {
      type: 'final_output', sessionId: ds.session.sessionId,
      content: 'Answer A.',
      lastUuid: 'uuid-a', turnId: 'turn-a',
      codexAppSettlement: {
        requestId: 'settle-a', generation: 'generation-1', seq: 1, dispatchId: 'dispatch-a',
      },
    } satisfies Extract<WorkerToDaemon, { type: 'final_output' }>;
    worker.emit('message', final);
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(ds.session.codexAppDispatchLedger).toHaveLength(1));
    expect(sessionReply).toHaveBeenCalledTimes(3);
    const notice = sessionReply.mock.calls.at(-1)!;
    expect(notice[2]).toBe('text');
    expect(notice[1]).toContain('230099');
    expect(notice[1]).not.toContain('Answer A.');
    expect(notice[5].replyTarget).toEqual({ mode: 'thread', rootMessageId: 'om_topic_a' });
    expect(notice[5].uuid).toHaveLength(50);
    expect(ds.agentAttention).toMatchObject({ kind: 'blocked', reason: 'card content 230099' });
    expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'codex_app_dispatch_persisted', requestId: 'settle-a', ok: true,
    }));
    expect(closeSession).not.toHaveBeenCalled();
  });

  it('retries a 230099 reply for a meeting receiver instead of sending the permanent-rejection notice', async () => {
    // A 230099 on a managed VC-meeting receiver is NOT a permanent card
    // rejection for this delivery path: the original card must be retried and
    // the fixed text notice (and attention row) must never fire.
    const cardRejection = { response: { status: 400, data: { code: 230099, msg: 'Invalid card schema' } } };
    const sessionReply = vi.fn()
      .mockRejectedValueOnce(cardRejection)
      .mockResolvedValueOnce('om_vc_retry');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    ds.scope = 'chat';
    ds.session.scope = 'chat';
    ds.session.vcMeetingReceiver = {
      listenerAppId: 'listener-app', meetingId: 'meeting-230099',
      memberId: 'member-230099', memberEpoch: 1,
    };
    const origin = {
      listenerAppId: 'listener-app', meetingId: 'meeting-230099', memberId: 'member-230099',
      memberEpoch: 1, agentAppId: 'app_test', ownerBootId: 'owner-boot', ownerEpoch: 1,
      membershipGeneration: 1, sinkOwnerGeneration: 1,
      receiverSessionId: ds.session.sessionId, larkMessageId: 'om_human_230099',
      replyTargetSenderOpenId: 'ou_human_a',
    };
    expect(applyVcMeetingMemberProjection(config.session.dataDir, {
      listenerAppId: origin.listenerAppId,
      meetingId: origin.meetingId,
      memberId: origin.memberId,
      memberEpoch: origin.memberEpoch,
      agentAppId: origin.agentAppId,
      ownerBootId: origin.ownerBootId,
      ownerEpoch: origin.ownerEpoch,
      role: 'minutes',
      membershipGeneration: origin.membershipGeneration,
      status: 'active',
      responseMode: 'silent',
      capabilities: ['meeting.read'],
      ownedSinks: [],
      sinkOwnerGeneration: origin.sinkOwnerGeneration,
      joinedAtIngestSeq: 0,
      receiverSessionId: origin.receiverSessionId,
      outputChatId: ds.chatId,
    })).toMatchObject({ ok: true });
    ds.session.vcMeetingImTurnOrigins = { om_human_230099: origin };
    const msg = {
      ...finalOutputMsg(),
      content: 'Meeting answer after the card rejection.',
      turnId: 'om_human_230099',
      lastUuid: 'bridge-230099',
    };
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
    deliver(ds, msg, 'tag', 0);
    await vi.advanceTimersByTimeAsync(30_000);

    // Same card retried exactly once; neither send is the fixed text notice.
    expect(sessionReply).toHaveBeenCalledTimes(2);
    for (const call of sessionReply.mock.calls) {
      expect(call[2]).not.toBe('text');
      expect(call[1]).toContain('Meeting answer after the card rejection.');
    }
    expect(ds.agentAttention).not.toMatchObject({ kind: 'blocked' });
  });

  it('retries a 230099 doc-comment reply instead of sending the permanent-rejection notice', async () => {
    // The document-comment channel delivers via replyToDocComment, not an
    // interactive Lark card; a 230099 there must retry the comment and must not
    // post the ordinary-Lark fixed text notice (which would go to the wrong
    // surface) or settle the turn as permanently rejected.
    const cardRejection = { response: { status: 400, data: { code: 230099, msg: 'Invalid card schema' } } };
    replyToDocCommentMock
      .mockReset()
      .mockRejectedValueOnce(cardRejection)
      .mockResolvedValueOnce(undefined);
    const sessionReply = vi.fn(async () => 'om_doc');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    ds.workingDir = ds.session.workingDir = '/custom/project';
    const target = {
      fileToken: 'doc-token-230099',
      fileType: 'docx',
      commentId: 'comment-230099',
      replyId: 'reply-230099',
      reactionId: 'reaction-230099',
    };
    ds.docCommentTurns = new Map([['turn-1', target]]);
    ds.session.docCommentTargets = {
      'turn-1': { ...target, turnId: 'turn-1' },
    };
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
    const content = '[协作技能](/home/alice/.agents/skills/a/SKILL.md)\n/custom/project/src/index.ts\nhttp://localhost:3000/report\nhttps://example.com/home/page?file=/tmp/x';
    deliver(ds, { ...finalOutputMsg(), content }, 'tag', 0);
    await vi.advanceTimersByTimeAsync(30_000);

    // The comment is retried on the document surface; no IM notice is posted.
    expect(replyToDocCommentMock).toHaveBeenCalledTimes(2);
    expect(replyToDocCommentMock.mock.calls[0][0]).toBe('app_test');
    expect(replyToDocCommentMock.mock.calls[1][0]).toBe('app_test');
    const published = replyToDocCommentMock.mock.calls[0][3];
    expect(published).not.toContain('/home/alice/');
    expect(published).not.toContain('/custom/project/');
    expect(published).not.toContain('localhost');
    expect(published).toContain('src/index.ts');
    expect(published).toContain('https://example.com/home/page?file=/tmp/x');
    expect(replyToDocCommentMock.mock.calls[1][3]).toBe(published);
    expect(sessionReply).not.toHaveBeenCalled();
    expect(ds.agentAttention).not.toMatchObject({ kind: 'blocked' });
  });

  it.each(['doc_comment', 'http_wait', 'http_async', 'suppressed'] as const)(
    'fails closed instead of leaking a recovered %s settlement into Lark',
    async deliverySink => {
      const sessionReply = vi.fn(async () => 'om_forbidden');
      initWorkerPool({
        sessionReply,
        getSessionWorkingDir: () => '/tmp',
        getActiveCount: () => 1,
        closeSession: vi.fn(),
      });
      const ds = makeDs();
      ds.adoptedFrom = undefined;
      ds.scope = 'chat';
      ds.session.scope = 'chat';
      ds.session.cliId = 'codex-app';
      ds.session.codexAppDispatchLedger = [{
        dispatchId: `dispatch-${deliverySink}`,
        turnId: `turn-${deliverySink}`,
        state: 'prepared',
        content: 'recovered payload',
        deliverySink,
      }];
      __testOnly_setupWorkerHandlers(ds, ds.worker as any);

      (ds.worker as any).emit('message', {
        type: 'final_output',
        sessionId: ds.session.sessionId,
        content: 'must not cross channels',
        lastUuid: `uuid-${deliverySink}`,
        turnId: `turn-${deliverySink}`,
        codexAppSettlement: {
          requestId: `settle-${deliverySink}`,
          generation: 'generation-recovered',
          seq: 1,
          dispatchId: `dispatch-${deliverySink}`,
        },
      } satisfies Extract<WorkerToDaemon, { type: 'final_output' }>);

      await vi.waitFor(() => expect(ds.session.codexAppDispatchLedger).toEqual([]));
      expect(sessionReply).not.toHaveBeenCalled();
      await vi.waitFor(() => expect((ds.worker as any).send).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'codex_app_dispatch_persisted',
          requestId: `settle-${deliverySink}`,
          ok: true,
        }),
      ));
    },
  );

  it.each([
    { name: 'non-steerable head', steerable: false, sink: 'lark' as const },
    { name: 'steerable but non-lark (doc_comment) head', steerable: true, sink: 'doc_comment' as const },
  ])(
    'R4-B4: rejects a steer_superseded settlement on a $name (ACK false, no pop, no mutation)',
    async ({ steerable, sink }) => {
      const sessionReply = vi.fn(async () => 'om_forbidden');
      initWorkerPool({
        sessionReply,
        getSessionWorkingDir: () => '/tmp',
        getActiveCount: () => 1,
        closeSession: vi.fn(),
      });
      const ds = makeDs();
      ds.adoptedFrom = undefined;
      ds.session.cliId = 'codex-app';
      // Two entries so the head has a successor — isolate the steerable/sink
      // rejection from the "no successor" rule (that is a separate worker check).
      const headEntry: any = {
        dispatchId: 'dispatch-sup-head', turnId: 'turn-sup-head', state: 'prepared',
        content: 'superseded head', deliverySink: sink,
        ...(steerable ? { codexAppSteerable: true } : {}),
      };
      ds.session.codexAppDispatchLedger = [
        headEntry,
        { dispatchId: 'dispatch-sup-next', turnId: 'turn-sup-next', state: 'accepted', content: 'next', deliverySink: 'lark', codexAppSteerable: true },
      ];
      __testOnly_setupWorkerHandlers(ds, ds.worker as any);

      (ds.worker as any).emit('message', {
        type: 'final_output', sessionId: ds.session.sessionId,
        content: '', lastUuid: 'uuid-sup-head', turnId: 'turn-sup-head',
        suppressDelivery: true,
        disposition: 'steer_superseded',
        codexAppSettlement: {
          requestId: 'settle-sup-head', generation: 'gen-sup', seq: 1, dispatchId: 'dispatch-sup-head',
        },
      } satisfies Extract<WorkerToDaemon, { type: 'final_output' }>);

      // ACK false, no delivery, and the ledger head is NOT popped (no mutation).
      await vi.waitFor(() => expect((ds.worker as any).send).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'codex_app_dispatch_persisted',
          requestId: 'settle-sup-head',
          ok: false,
        }),
      ));
      expect(sessionReply).not.toHaveBeenCalled();
      expect(ds.session.codexAppDispatchLedger?.[0]?.dispatchId).toBe('dispatch-sup-head');
      expect(ds.session.codexAppDispatchLedger?.length).toBe(2);
    },
  );

  it.each([{ codexAppSteerable: true }, { codexAppReceiveSteer: true }] as const)(
    'R4-B4: commits a steer_superseded settlement on an eligible Lark head (%j)', async rootPolicy => {
    const sessionReply = vi.fn(async () => 'om_forbidden');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.session.cliId = 'codex-app';
    ds.session.codexAppDispatchLedger = [
      { dispatchId: 'dispatch-ok-head', turnId: 'turn-ok-head', state: 'prepared', content: 'superseded', deliverySink: 'lark', ...rootPolicy },
      { dispatchId: 'dispatch-ok-next', turnId: 'turn-ok-next', state: 'accepted', content: 'real', deliverySink: 'lark', codexAppSteerable: true },
    ];
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', {
      type: 'final_output', sessionId: ds.session.sessionId,
      content: '', lastUuid: 'uuid-ok-head', turnId: 'turn-ok-head',
      suppressDelivery: true,
      disposition: 'steer_superseded',
      codexAppSettlement: {
        requestId: 'settle-ok-head', generation: 'gen-ok', seq: 1, dispatchId: 'dispatch-ok-head',
      },
    } satisfies Extract<WorkerToDaemon, { type: 'final_output' }>);

    // ACK true, ledger head popped (durable FIFO advanced), but never delivered.
    await vi.waitFor(() => expect((ds.worker as any).send).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'codex_app_dispatch_persisted',
        requestId: 'settle-ok-head',
        ok: true,
      }),
    ));
    expect(sessionReply).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(ds.session.codexAppDispatchLedger?.length).toBe(1));
    expect(ds.session.codexAppDispatchLedger?.[0]?.dispatchId).toBe('dispatch-ok-next');
  });

  it('R5-B4-2: rejects a steer_superseded on a steerable head with an UNDEFINED sink (legacy/mixed ledger fails closed)', async () => {
    const sessionReply = vi.fn(async () => 'om_forbidden');
    initWorkerPool({
      sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn(),
    });
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.session.cliId = 'codex-app';
    // steerable=true but deliverySink MISSING — admission always writes both, so
    // this can only be a mixed/corrupt/legacy ledger and must fail closed.
    ds.session.codexAppDispatchLedger = [
      { dispatchId: 'dispatch-nosink-head', turnId: 'turn-nosink-head', state: 'prepared', content: 'x', codexAppSteerable: true },
      { dispatchId: 'dispatch-nosink-next', turnId: 'turn-nosink-next', state: 'accepted', content: 'y', deliverySink: 'lark', codexAppSteerable: true },
    ];
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', {
      type: 'final_output', sessionId: ds.session.sessionId,
      content: '', lastUuid: 'uuid-nosink', turnId: 'turn-nosink-head',
      suppressDelivery: true, disposition: 'steer_superseded',
      codexAppSettlement: { requestId: 'settle-nosink', generation: 'gen-ns', seq: 1, dispatchId: 'dispatch-nosink-head' },
    } satisfies Extract<WorkerToDaemon, { type: 'final_output' }>);

    await vi.waitFor(() => expect((ds.worker as any).send).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'codex_app_dispatch_persisted', requestId: 'settle-nosink', ok: false }),
    ));
    expect(sessionReply).not.toHaveBeenCalled();
    expect(ds.session.codexAppDispatchLedger?.length).toBe(2);
    expect(ds.session.codexAppDispatchLedger?.[0]?.dispatchId).toBe('dispatch-nosink-head');
  });

  it('R5-B4-2: rejects a steer_superseded on the SOLE remaining head (no successor — a lone forged superseded must not commit)', async () => {
    const sessionReply = vi.fn(async () => 'om_forbidden');
    initWorkerPool({
      sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn(),
    });
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.session.cliId = 'codex-app';
    // A perfectly steerable Lark head — but it is the ONLY entry. A superseded
    // member must have a real successor; the sole head can only settle as a real
    // final. A lone forged superseded would otherwise silently commit it.
    ds.session.codexAppDispatchLedger = [
      { dispatchId: 'dispatch-solo', turnId: 'turn-solo', state: 'prepared', content: 'solo', deliverySink: 'lark', codexAppSteerable: true },
    ];
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', {
      type: 'final_output', sessionId: ds.session.sessionId,
      content: '', lastUuid: 'uuid-solo', turnId: 'turn-solo',
      suppressDelivery: true, disposition: 'steer_superseded',
      codexAppSettlement: { requestId: 'settle-solo', generation: 'gen-solo', seq: 1, dispatchId: 'dispatch-solo' },
    } satisfies Extract<WorkerToDaemon, { type: 'final_output' }>);

    await vi.waitFor(() => expect((ds.worker as any).send).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'codex_app_dispatch_persisted', requestId: 'settle-solo', ok: false }),
    ));
    expect(sessionReply).not.toHaveBeenCalled();
    expect(ds.session.codexAppDispatchLedger?.length).toBe(1);
    expect(ds.session.codexAppDispatchLedger?.[0]?.dispatchId).toBe('dispatch-solo');
  });

  it('R7-B2 daemon half: a two-member steered group settles through the REAL daemon handler — superseded head persisted+suppressed (not delivered), real member delivered, ledger drains', async () => {
    // DAEMON-SIDE of the round-trip: drives the real setupWorkerHandlers ledger
    // preview → store-write → ACK path (not a worker-side fake ACK). Member 1 is
    // steer_superseded (must commit + NOT deliver), member 2 is the real final
    // (must deliver). Proves the daemon accepts the superseded, advances the FIFO,
    // and only delivers the real member — the half the worker integration test
    // stubs with a deterministic ACK.
    const sessionReply = vi.fn(async () => 'om_delivered');
    initWorkerPool({
      sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn(),
    });
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.session.cliId = 'codex-app';
    ds.session.codexAppDispatchLedger = [
      { dispatchId: 'd-grp-1', turnId: 'turn-grp-1', state: 'prepared', content: '', deliverySink: 'lark', codexAppSteerable: true, replyTarget: { mode: 'thread', rootMessageId: 'om_grp' } },
      { dispatchId: 'd-grp-2', turnId: 'turn-grp-2', state: 'accepted', content: 'real answer', deliverySink: 'lark', codexAppSteerable: true, replyTarget: { mode: 'thread', rootMessageId: 'om_grp' } },
    ];
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    // Member 1: superseded — persisted + suppressed (no delivery), pops the head.
    (ds.worker as any).emit('message', {
      type: 'final_output', sessionId: ds.session.sessionId,
      content: '', lastUuid: 'uuid-grp-1', turnId: 'turn-grp-1',
      suppressDelivery: true, disposition: 'steer_superseded',
      codexAppSettlement: { requestId: 'settle-grp-1', generation: 'gen-grp', seq: 1, dispatchId: 'd-grp-1' },
    } satisfies Extract<WorkerToDaemon, { type: 'final_output' }>);
    await vi.waitFor(() => expect((ds.worker as any).send).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'codex_app_dispatch_persisted', requestId: 'settle-grp-1', ok: true })));
    await vi.waitFor(() => expect(ds.session.codexAppDispatchLedger?.length).toBe(1));
    expect(sessionReply).not.toHaveBeenCalled(); // superseded head NOT delivered

    // Member 2 becomes the head; the runner submits it (accepted → prepared)
    // before its final can settle — mirror that transition through the real handler.
    (ds.worker as any).emit('message', {
      type: 'codex_app_dispatch_transition',
      sessionId: ds.session.sessionId,
      requestId: 'prepare-grp-2',
      operation: 'submit',
      entries: [{ dispatchId: 'd-grp-2', turnId: 'turn-grp-2' }],
    } satisfies Extract<WorkerToDaemon, { type: 'codex_app_dispatch_transition' }>);
    await vi.waitFor(() => expect(ds.session.codexAppDispatchLedger?.[0]?.state).toBe('prepared'));

    // Member 2: the real final — delivered, ledger fully drains.
    (ds.worker as any).emit('message', {
      type: 'final_output', sessionId: ds.session.sessionId,
      content: 'real answer', lastUuid: 'uuid-grp-2', turnId: 'turn-grp-2',
      codexAppSettlement: { requestId: 'settle-grp-2', generation: 'gen-grp', seq: 2, dispatchId: 'd-grp-2' },
    } satisfies Extract<WorkerToDaemon, { type: 'final_output' }>);
    await vi.advanceTimersByTimeAsync(10);
    await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledTimes(1)); // real member delivered
    // codex R7 delta: assert the daemon returns the REAL final's persistence ACK
    // too (not only the superseded head's settle-grp-1). Without this, a daemon
    // that forgets to ACK the last member would still drain the ledger + deliver
    // to Lark here, but the real worker would hang forever in
    // waitForCodexAppDaemonPersistence — invisible to a delivery-only assertion.
    await vi.waitFor(() => expect((ds.worker as any).send).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'codex_app_dispatch_persisted', requestId: 'settle-grp-2', ok: true })));
    await vi.waitFor(() => expect(ds.session.codexAppDispatchLedger ?? []).toEqual([]));
  });

  it('persists an interrupted Codex App trigger before acknowledging the signed final', async () => {
    const sessionReply = vi.fn(async () => 'om_delivered');
    const onTurnTerminal = vi.fn(async () => {});
    initWorkerPool({ sessionReply, onTurnTerminal, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    ds.session.sessionId = 'sid-codex-app-cancelled';
    ds.adoptedFrom = undefined;
    ds.session.cliId = 'codex-app';
    ds.asyncTriggerResults = new Map([['first', { status: 'pending', createdAt: 1 }]]);
    ds.session.codexAppDispatchLedger = [
      { dispatchId: 'first', turnId: 'first', dispatchAttempt: 1, state: 'prepared', content: 'first', deliverySink: 'http_async' },
      { dispatchId: 'next', turnId: 'next', dispatchAttempt: 1, state: 'accepted', content: 'next', deliverySink: 'lark' },
    ];
    __testOnly_setupWorkerHandlers(ds, ds.worker!);
    const final = {
      type: 'final_output', sessionId: ds.session.sessionId, content: '', lastUuid: 'first', turnId: 'first', dispatchAttempt: 1,
      suppressDelivery: true, codexAppCancelled: true,
      codexAppSettlement: { requestId: 'stop-first', generation: 'gen-stop', seq: 1, dispatchId: 'first' },
    } satisfies Extract<WorkerToDaemon, { type: 'final_output' }>;
    ds.worker!.emit('message', final);
    await vi.waitFor(() => expect(ds.worker!.send).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'codex_app_dispatch_persisted', requestId: 'stop-first', ok: true })));
    const { lookup } = await import('../src/services/async-trigger-store.js');
    expect(lookup(ds.session.sessionId, 'first')?.result.status).toBe('interrupted');
    expect(onTurnTerminal).toHaveBeenCalledWith(ds, expect.objectContaining({ turnId: 'first', status: 'cancelled' }), expect.anything());
    expect(ds.session.codexAppDispatchLedger).toMatchObject([{ turnId: 'next', state: 'accepted' }]);
    ds.worker!.emit('message', { ...final, codexAppSettlement: { ...final.codexAppSettlement, requestId: 'replay' } });
    await vi.waitFor(() => expect(ds.worker!.send).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'codex_app_dispatch_persisted', requestId: 'replay', ok: true })));
    expect(onTurnTerminal).toHaveBeenCalledTimes(1);
    expect(sessionReply).not.toHaveBeenCalled();
  });

  // Swap only the trigger file, leaving both the original durable records and
  // the session store intact. The real async store now encounters EISDIR.
  function blockTriggerFile(ds: DaemonSession): () => void {
    const path = join(config.session.dataDir, 'async-triggers', ds.session.sessionId + '.json');
    renameSync(path, path + '.bak');
    mkdirSync(path);
    return () => {
      rmSync(path, { recursive: true });
      renameSync(path + '.bak', path);
    };
  }

  function coldResult(ds: DaemonSession, turnId: string, storedStatus: 'open' | 'closed') {
    return resolveAsyncTriggerState({
      sessionId: ds.session.sessionId, chatId: ds.chatId, liveActive: false, storedStatus,
      requestedTriggerId: turnId, persisted: asyncTriggerStore.lookup(ds.session.sessionId, turnId),
    });
  }

  it.each([false, true])('keeps durable evidence after a silent write failure (close confirmed: %s)', async closeConfirmed => {
    const sessions = await vi.importActual<typeof import('../src/services/session-store.js')>('../src/services/session-store.js');
    const ds = makeDs();
    sessions.init(ds.larkAppId);
    ds.chatId = 'http_async_fixture';
    ds.session = sessions.createSession(ds.chatId, 'om_silent', 'silent fixture');
    const closeSession = vi.fn(async () => {
      if (closeConfirmed) sessions.closeSession(ds.session.sessionId, { cleanupBridgeMarkers: false });
      return closeConfirmed;
    });
    initWorkerPool({ sessionReply: vi.fn(), getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession });
    const turnId = 'silent-turn';
    ds.asyncTriggerResults = new Map([[turnId, { status: 'pending', createdAt: 1 }]]);
    const stamp = { ownerLarkAppId: ds.larkAppId, key: 'k', kind: 'turn' as const, workerGeneration: 1 };
    ds.idempotentAsyncTurns = new Map([[turnId, stamp], ['sibling', { ...stamp, key: 'other' }]]);
    asyncTriggerStore.recordPending(ds.session.sessionId, turnId, Date.now(), ds.larkAppId);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    const terminal = () => (ds.worker as any).emit('message', {
      type: 'turn_terminal', sessionId: ds.session.sessionId, turnId, status: 'completed',
      outputDisposition: 'nothing_to_send',
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    const restore = blockTriggerFile(ds);
    try {
      terminal();
      await vi.waitFor(() => expect(closeSession).toHaveBeenCalledWith(ds));
      expect(ds.asyncTriggerResults.get(turnId)?.status).toBe('pending');
      expect(ds.idempotentAsyncTurns.has(turnId)).toBe(true);
    } finally {
      restore();
    }
    // Reopen SQLite with no in-memory projection, exactly as on daemon boot.
    sessions.init(ds.larkAppId, { owner: false });
    const statusAfterRestart = sessions.getSession(ds.session.sessionId)?.status;
    expect(statusAfterRestart).toBe(closeConfirmed ? 'closed' : 'active');
    expect(coldResult(ds, turnId, statusAfterRestart === 'closed' ? 'closed' : 'open').state)
      .toBe(closeConfirmed ? 'failed' : 'running');
    sessions.init(ds.larkAppId, { owner: false });
    if (closeConfirmed) return;
    terminal();
    await vi.waitFor(() => expect(ds.asyncTriggerResults.get(turnId)?.status).toBe('completed'));
    expect(coldResult(ds, turnId, 'open')).toMatchObject({ state: 'completed', output: { content: '' } });
    expect(ds.idempotentAsyncTurns.has(turnId)).toBe(false);
    expect(ds.idempotentAsyncTurns.has('sibling')).toBe(true);
  });

  async function prepareHttpSteerGroup() {
    const sessionReply = vi.fn(async () => 'om_delivered');
    const closeSession = vi.fn(async () => false);
    initWorkerPool({
      sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession,
    });
    const ds = makeDs();
    ds.session.sessionId = 'sid-http-steer-async';
    ds.adoptedFrom = undefined;
    ds.session.cliId = 'codex-app';
    ds.asyncTriggerResults = new Map([
      ['turn-http-grp-1', { status: 'pending' as const, createdAt: 1 }],
      ['turn-http-grp-2', { status: 'pending' as const, createdAt: 2 }],
    ]);
    ds.idempotentAsyncTurns = new Map([
      ['turn-http-grp-1', { ownerLarkAppId: 'app_test', key: 'k1', kind: 'turn' as const, workerGeneration: 1 }],
    ]);
    ds.session.codexAppDispatchLedger = [
      { dispatchId: 'd-http-grp-1', turnId: 'turn-http-grp-1', state: 'prepared', content: '', deliverySink: 'http_async', codexAppSteerable: true },
      { dispatchId: 'd-http-grp-2', turnId: 'turn-http-grp-2', state: 'accepted', content: 'merged answer', deliverySink: 'http_async', codexAppSteerable: true },
    ];
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    // Member 1: superseded — ACK true, ledger pops, parked for fan-out, no Lark.
    (ds.worker as any).emit('message', {
      type: 'final_output', sessionId: ds.session.sessionId,
      content: '', lastUuid: 'uuid-http-grp-1', turnId: 'turn-http-grp-1',
      suppressDelivery: true, disposition: 'steer_superseded',
      codexAppSettlement: { requestId: 'settle-http-grp-1', generation: 'gen-http-grp', seq: 1, dispatchId: 'd-http-grp-1' },
    } satisfies Extract<WorkerToDaemon, { type: 'final_output' }>);
    await vi.waitFor(() => expect((ds.worker as any).send).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'codex_app_dispatch_persisted', requestId: 'settle-http-grp-1', ok: true })));
    await vi.waitFor(() => expect(ds.session.codexAppDispatchLedger?.length).toBe(1));
    expect(sessionReply).not.toHaveBeenCalled();
    // Still pending: the merged answer has not arrived yet.
    expect(ds.asyncTriggerResults.get('turn-http-grp-1')?.status).toBe('pending');

    // Member 2: submit (accepted → prepared), then the real merged final.
    (ds.worker as any).emit('message', {
      type: 'codex_app_dispatch_transition',
      sessionId: ds.session.sessionId,
      requestId: 'prepare-http-grp-2',
      operation: 'submit',
      entries: [{ dispatchId: 'd-http-grp-2', turnId: 'turn-http-grp-2' }],
    } satisfies Extract<WorkerToDaemon, { type: 'codex_app_dispatch_transition' }>);
    await vi.waitFor(() => expect(ds.session.codexAppDispatchLedger?.[0]?.state).toBe('prepared'));
    const finish = () => (ds.worker as any).emit('message', {
      type: 'final_output', sessionId: ds.session.sessionId,
      content: 'merged answer', lastUuid: 'uuid-http-grp-2', turnId: 'turn-http-grp-2',
      codexAppSettlement: { requestId: 'settle-http-grp-2', generation: 'gen-http-grp', seq: 2, dispatchId: 'd-http-grp-2' },
    } satisfies Extract<WorkerToDaemon, { type: 'final_output' }>);

    return { ds, sessionReply, closeSession, finish };
  }

  it('HTTP steer: an http_async steer group fans the REAL final out to the superseded member (in-memory + durable, no Lark)', async () => {
    const { ds, sessionReply, finish } = await prepareHttpSteerGroup();
    finish();
    // The real final resolves BOTH members with the merged answer.
    await vi.waitFor(() => expect(ds.asyncTriggerResults.get('turn-http-grp-1')?.status).toBe('completed'));
    expect(ds.asyncTriggerResults.get('turn-http-grp-1')?.content).toBe('merged answer');
    expect(ds.asyncTriggerResults.get('turn-http-grp-1')?.usage).toBeUndefined(); // usage belongs to the real trigger only
    expect(ds.asyncTriggerResults.get('turn-http-grp-2')?.status).toBe('completed');
    expect(ds.asyncTriggerResults.get('turn-http-grp-2')?.content).toBe('merged answer');
    // The convergence entry is dropped so a later graceful worker exit cannot
    // retro-fail the merged root turn.
    expect(ds.idempotentAsyncTurns.has('turn-http-grp-1')).toBe(false);
    await vi.waitFor(() => expect(ds.session.codexAppDispatchLedger ?? []).toEqual([]));
    expect(sessionReply).not.toHaveBeenCalled(); // HTTP-only group never touches Lark
    // Durable fan-out: the superseded triggerId itself is a completed record.
    const persisted1 = asyncTriggerStore.lookup(ds.session.sessionId, 'turn-http-grp-1');
    expect(persisted1?.result.status).toBe('completed');
    expect(persisted1?.result.content).toBe('merged answer');
    expect(persisted1?.result.usage).toBeUndefined();
  });

  it.each(['interrupted', 'failed'] as const)('HTTP steer: preserves a parked member already durably %s', async status => {
    const { ds, finish, sessionReply, closeSession } = await prepareHttpSteerGroup();
    const turnId = 'turn-http-grp-1';
    if (status === 'interrupted') {
      asyncTriggerStore.recordInterruptedStrict(ds.session.sessionId, turnId, Date.now(), ds.larkAppId);
    } else {
      asyncTriggerStore.recordTerminalFailureStrict(ds.session.sessionId, turnId, Date.now(), ds.larkAppId, 'provider_error');
    }
    finish();
    await vi.waitFor(() => expect(ds.asyncTriggerResults?.get('turn-http-grp-2')?.status).toBe('completed'));
    await vi.waitFor(() => expect(ds.asyncTriggerResults?.has(turnId)).toBe(false));
    expect(coldResult(ds, turnId, 'open').state).toBe(status);
    expect(ds.idempotentAsyncTurns?.has(turnId)).toBe(false);
    expect(closeSession).not.toHaveBeenCalled();
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('HTTP steer: a stale in-memory completion cannot mask a durably interrupted member', async () => {
    const { ds, finish, closeSession } = await prepareHttpSteerGroup();
    const turnId = 'turn-http-grp-1';
    asyncTriggerStore.recordInterruptedStrict(ds.session.sessionId, turnId, Date.now(), ds.larkAppId);
    ds.asyncTriggerResults!.set(turnId, { status: 'completed', content: 'stale answer', createdAt: 1, completedAt: 2 });
    finish();
    await vi.waitFor(() => expect(ds.idempotentAsyncTurns?.has(turnId)).toBe(false));
    const result = resolveAsyncTriggerState({
      sessionId: ds.session.sessionId, chatId: ds.chatId, liveActive: true, requestedTriggerId: turnId,
      memResult: ds.asyncTriggerResults?.get(turnId), memTriggerId: turnId,
      persisted: asyncTriggerStore.lookup(ds.session.sessionId, turnId),
    });
    expect(result.state).toBe('interrupted');
    expect(closeSession).not.toHaveBeenCalled();
  });

  it('HTTP steer: retains diagnostics for the very same durable provider failure', async () => {
    const { ds, finish, closeSession } = await prepareHttpSteerGroup();
    const turnId = 'turn-http-grp-1';
    const failedAt = Date.now();
    asyncTriggerStore.recordTerminalFailureStrict(ds.session.sessionId, turnId, failedAt, ds.larkAppId, 'provider_error');
    ds.asyncTriggerResults!.set(turnId, { status: 'failed', createdAt: 1, failedAt,
      terminalErrorCode: 'provider_error', terminalErrorDetail: 'provider diagnostic' });
    finish();
    await vi.waitFor(() => expect(ds.idempotentAsyncTurns?.has(turnId)).toBe(false));
    expect(ds.asyncTriggerResults?.get(turnId)?.terminalErrorDetail).toBe('provider diagnostic');
    expect(closeSession).not.toHaveBeenCalled();
  });

  it('HTTP steer: a write failure confined to the parked member keeps its convergence stamp', async () => {
    const { ds, finish, closeSession } = await prepareHttpSteerGroup();
    const turnId = 'turn-http-grp-1';
    // The real successor is durable before the ledger is drained. Make only
    // the subsequent mirrored write encounter an unavailable trigger file.
    let restore: (() => void) | undefined;
    updateSessionMock.mockImplementation(() => {
      if (!restore && ds.session.codexAppDispatchLedger?.length === 0) restore = blockTriggerFile(ds);
    });
    try {
      finish();
      await vi.waitFor(() => expect(closeSession).toHaveBeenCalledWith(ds));
      expect(ds.idempotentAsyncTurns?.has(turnId)).toBe(true);
      expect(ds.asyncTriggerResults?.get(turnId)?.status).toBe('pending');
    } finally {
      updateSessionMock.mockReset();
      restore?.();
    }
    expect(asyncTriggerStore.lookup(ds.session.sessionId, turnId)?.result).toMatchObject({
      status: 'pending', steerParkedBy: 'turn-http-grp-2',
    });
    expect(coldResult(ds, 'turn-http-grp-2', 'open')).toMatchObject({ state: 'completed', output: { content: 'merged answer' } });
  });

  it('HTTP steer: an http_wait steer group resolves the superseded member\'s open wait promise with the merged answer', async () => {
    const sessionReply = vi.fn(async () => 'om_delivered');
    const resolveRootWait = vi.fn();
    initWorkerPool({
      sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn(),
    });
    const ds = makeDs();
    ds.session.sessionId = 'sid-http-steer-wait';
    ds.adoptedFrom = undefined;
    ds.session.cliId = 'codex-app';
    ds.pendingWaitPromises = new Map([
      ['turn-wait-grp-1', { resolve: resolveRootWait }],
      ['turn-wait-grp-2', { resolve: vi.fn() }],
    ]);
    ds.session.codexAppDispatchLedger = [
      { dispatchId: 'd-wait-grp-1', turnId: 'turn-wait-grp-1', state: 'prepared', content: '', deliverySink: 'http_wait', codexAppSteerable: true },
      { dispatchId: 'd-wait-grp-2', turnId: 'turn-wait-grp-2', state: 'accepted', content: 'merged', deliverySink: 'http_wait', codexAppSteerable: true },
    ];
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', {
      type: 'final_output', sessionId: ds.session.sessionId,
      content: '', lastUuid: 'uuid-wait-grp-1', turnId: 'turn-wait-grp-1',
      suppressDelivery: true, disposition: 'steer_superseded',
      codexAppSettlement: { requestId: 'settle-wait-grp-1', generation: 'gen-wait-grp', seq: 1, dispatchId: 'd-wait-grp-1' },
    } satisfies Extract<WorkerToDaemon, { type: 'final_output' }>);
    await vi.waitFor(() => expect((ds.worker as any).send).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'codex_app_dispatch_persisted', requestId: 'settle-wait-grp-1', ok: true })));
    expect(resolveRootWait).not.toHaveBeenCalled(); // parked until the real final

    (ds.worker as any).emit('message', {
      type: 'codex_app_dispatch_transition', sessionId: ds.session.sessionId,
      requestId: 'prepare-wait-grp-2', operation: 'submit',
      entries: [{ dispatchId: 'd-wait-grp-2', turnId: 'turn-wait-grp-2' }],
    } satisfies Extract<WorkerToDaemon, { type: 'codex_app_dispatch_transition' }>);
    await vi.waitFor(() => expect(ds.session.codexAppDispatchLedger?.[0]?.state).toBe('prepared'));
    (ds.worker as any).emit('message', {
      type: 'final_output', sessionId: ds.session.sessionId,
      content: 'merged answer', lastUuid: 'uuid-wait-grp-2', turnId: 'turn-wait-grp-2',
      codexAppSettlement: { requestId: 'settle-wait-grp-2', generation: 'gen-wait-grp', seq: 2, dispatchId: 'd-wait-grp-2' },
    } satisfies Extract<WorkerToDaemon, { type: 'final_output' }>);

    await vi.waitFor(() => expect(resolveRootWait).toHaveBeenCalledWith('merged answer'));
    await vi.waitFor(() => expect(ds.session.codexAppDispatchLedger ?? []).toEqual([]));
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('HTTP steer: pruning fanout state on ledger drain stops a later real final resolving the parked failure-group member', async () => {
    // Failure shape: the group's last head dies (turn_terminal / recovery fence)
    // and the ledger drains WITHOUT a real final settle. The onCodexAppLedgerDrained
    // chokepoint prunes the parked in-memory fanout state so the parked member
    // converges through its own terminal/closed-session paths — and a final that
    // settles afterwards must never retroactively fan content into it (the FIFO
    // group is already over).
    const sessionReply = vi.fn(async () => 'om_delivered');
    initWorkerPool({
      sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn(),
    });
    const ds = makeDs();
    ds.session.sessionId = 'sid-http-steer-prune';
    ds.adoptedFrom = undefined;
    ds.session.cliId = 'codex-app';
    ds.asyncTriggerResults = new Map([
      ['turn-prune-1', { status: 'pending' as const, createdAt: 1 }],
      ['turn-prune-2', { status: 'pending' as const, createdAt: 2 }],
    ]);
    ds.session.codexAppDispatchLedger = [
      { dispatchId: 'd-prune-1', turnId: 'turn-prune-1', state: 'prepared', content: '', deliverySink: 'http_async', codexAppSteerable: true },
      { dispatchId: 'd-prune-2', turnId: 'turn-prune-2', state: 'accepted', content: 'merged answer', deliverySink: 'http_async', codexAppSteerable: true },
    ];
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    // Member 1 settles superseded → parked for fan-out.
    (ds.worker as any).emit('message', {
      type: 'final_output', sessionId: ds.session.sessionId,
      content: '', lastUuid: 'uuid-prune-1', turnId: 'turn-prune-1',
      suppressDelivery: true, disposition: 'steer_superseded',
      codexAppSettlement: { requestId: 'settle-prune-1', generation: 'gen-prune', seq: 1, dispatchId: 'd-prune-1' },
    } satisfies Extract<WorkerToDaemon, { type: 'final_output' }>);
    await vi.waitFor(() => expect((ds.worker as any).send).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'codex_app_dispatch_persisted', requestId: 'settle-prune-1', ok: true })));
    expect(ds.asyncTriggerResults.get('turn-prune-1')?.status).toBe('pending');

    // The failure path drains the ledger (terminal/recovery fence). The daemon's
    // onCodexAppLedgerDrained chokepoint prunes the parked group state at that
    // point. Simulate that prune while T2 is still queued.
    pruneSteerFanoutState(ds.session.sessionId);

    // T2 then settles through the normal FIFO path (submit → real final). With
    // the park table pruned its real final must NOT fan out to member 1.
    (ds.worker as any).emit('message', {
      type: 'codex_app_dispatch_transition',
      sessionId: ds.session.sessionId,
      requestId: 'prepare-prune-2',
      operation: 'submit',
      entries: [{ dispatchId: 'd-prune-2', turnId: 'turn-prune-2' }],
    } satisfies Extract<WorkerToDaemon, { type: 'codex_app_dispatch_transition' }>);
    await vi.waitFor(() => expect(ds.session.codexAppDispatchLedger?.[0]?.state).toBe('prepared'));
    (ds.worker as any).emit('message', {
      type: 'final_output', sessionId: ds.session.sessionId,
      content: 'late merged answer', lastUuid: 'uuid-prune-2', turnId: 'turn-prune-2',
      codexAppSettlement: { requestId: 'settle-prune-2', generation: 'gen-prune', seq: 2, dispatchId: 'd-prune-2' },
    } satisfies Extract<WorkerToDaemon, { type: 'final_output' }>);

    // T2 completes normally; wait for its SETTLEMENT ACK, not just the
    // asyncResult completion — fan-out runs synchronously right after that ACK
    // in the same handler continuation, so observing the ACK proves any
    // (incorrect) fan-out onto member 1 has already happened or been skipped.
    await vi.waitFor(() => expect((ds.worker as any).send).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'codex_app_dispatch_persisted', requestId: 'settle-prune-2', ok: true })));
    // Member 1 was pruned and stays pending for its own convergence path — the
    // pruned park table must NOT have fanned T2's content into it.
    expect(ds.asyncTriggerResults.get('turn-prune-1')?.status).toBe('pending');
    expect(ds.asyncTriggerResults.get('turn-prune-1')?.content).toBeUndefined();
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('still resolves a live HTTP wait sink without posting to Lark', async () => {
    const sessionReply = vi.fn(async () => 'om_forbidden');
    const resolveWait = vi.fn();
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.session.cliId = 'codex-app';
    ds.pendingWaitPromises = new Map([['turn-wait-live', { resolve: resolveWait }]]);
    ds.session.codexAppDispatchLedger = [{
      dispatchId: 'dispatch-wait-live',
      turnId: 'turn-wait-live',
      state: 'prepared',
      content: 'live payload',
      deliverySink: 'http_wait',
    }];
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', {
      type: 'final_output', sessionId: ds.session.sessionId,
      content: 'HTTP answer', lastUuid: 'uuid-wait-live', turnId: 'turn-wait-live',
      codexAppSettlement: {
        requestId: 'settle-wait-live', generation: 'generation-live', seq: 1,
        dispatchId: 'dispatch-wait-live',
      },
    } satisfies Extract<WorkerToDaemon, { type: 'final_output' }>);

    await vi.waitFor(() => expect(resolveWait).toHaveBeenCalledWith('HTTP answer'));
    await vi.waitFor(() => expect(ds.session.codexAppDispatchLedger).toEqual([]));
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('abandons a delayed final before external delivery when worker/session ownership changes', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    let owned = true;
    const complete = vi.fn();

    __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0, complete, () => owned);
    owned = false;
    await vi.advanceTimersByTimeAsync(10);

    expect(sessionReply).not.toHaveBeenCalled();
    expect(complete).toHaveBeenCalledWith(false);
    expect(ds.lastBridgeEmittedUuid).toBeUndefined();
  });

  it('clears a LinkRef draft when the provider confirms delivery before ownership changes', async () => {
    let owned = true;
    const clearPendingDraft = vi.fn();
    linkRefRuntime.current = {
      prepareFinalDraft: vi.fn(() => ({ content: 'expanded answer', draftPending: true })),
      clearPendingDraft,
    };
    const sessionReply = vi.fn(async () => {
      owned = false;
      return 'om_provider_confirmed';
    });
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    const complete = vi.fn();
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;

    __testOnly_deliverFinalOutput(ds, {
      ...finalOutputMsg(),
      content: '{{botmux_link:lr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa}}',
      linkRefMode: 'enabled',
    }, 'tag', 0, complete, () => owned);
    await vi.advanceTimersByTimeAsync(10);

    expect(sessionReply).toHaveBeenCalledOnce();
    expect(complete).toHaveBeenCalledWith(true, 'om_provider_confirmed');
    expect(clearPendingDraft).toHaveBeenCalledOnce();
  });

  it.each(['revoked_after_receipt', 'card_rejected_fallback_delivered', 'card_rejected_unrecoverable', 'local_address_rejected'] as const)('settles the real handoff delivery pipeline for %s', async scenario => {
    const previousDir = config.session.dataDir;
    const directory = mkdtempSync(join(tmpdir(), 'handoff-real-pool-'));
    (config.session as any).dataDir = directory;
    const store = new FinalOutputHandoffStore(directory, 'cli_test');
    try {
      const ds = makeDs(); ds.adoptedFrom = undefined; ds.larkAppId = 'cli_test'; ds.scope = 'thread';
      ds.workingDir = '/custom/project';
      const output = { sessionId: ds.session.sessionId, turnId: 'om_handoff', lastUuid: 'handoff-native', content: 'final answer /custom/project/src/index.ts' };
      const snapshot = finalOutputSnapshot(ds.larkAppId, output);
      store.accept(snapshot, { mode: 'thread', rootMessageId: 'om_original_target' }, 'ou_original_requester');
      let allowed = true;
      const sessionReply = vi.fn(async (_root: string, body: string, kind: string) => {
        if (scenario === 'card_rejected_fallback_delivered' && kind === 'interactive') {
          throw { response: { data: { code: 230099, msg: 'rejected card' } } };
        }
        if (scenario === 'card_rejected_unrecoverable' && kind === 'interactive') {
          throw { response: { data: { code: 230025, msg: 'content too long' } } };
        }
        if (scenario === 'local_address_rejected' && kind === 'interactive') throw new LocalAddressOutboundError();
        if (scenario === 'revoked_after_receipt') allowed = false;
        return kind === 'text' ? 'om_text_delivery' : 'om_known_final';
      });
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js');
      const ledger = new TurnSendLedger(directory);
      const host = new FinalOutputHandoffHost(store, {
        available: () => allowed ? 'ready' : 'cancelled', error: vi.fn(),
        knownReceipt: () => { const final = ledger.read({ larkAppId: ds.larkAppId, sessionId: output.sessionId, turnId: output.turnId })?.final; return final ? { messageId: final.messageId } : undefined; },
        deliver: (record, control) => {
          const context: any = { record, store, control, suppressed: false };
          return new Promise((resolve, reject) => __testOnly_deliverFinalOutput(ds, { type: 'final_output', ...output }, 'handoff-test', 0,
            (ok, id) => context.rejectedReason ? reject(new FinalOutputRejectedError(context.rejectedReason))
              : ok && id ? resolve({ messageId: id }) : reject(new Error('unconfirmed')),
            control.owns, record.target, undefined, undefined, { omitImages: true }, context));
        },
      });
      const run = host.pump();
      await vi.advanceTimersByTimeAsync(100);
      await run;
      expect(sessionReply.mock.calls[0][1]).not.toContain('/custom/project/');
      expect(sessionReply.mock.calls[0][1]).toContain('src/index.ts');
      if (scenario === 'revoked_after_receipt') {
        expect(sessionReply).toHaveBeenCalledTimes(1);
        expect(store.read(snapshot.intentId)).toMatchObject({ state: 'delivered', messageId: 'om_known_final' });
      } else if (scenario === 'card_rejected_fallback_delivered') {
        expect(sessionReply).toHaveBeenCalledTimes(2);
        expect(sessionReply.mock.calls[0][2]).toBe('interactive');
        expect(sessionReply.mock.calls[1][2]).toBe('text');
        expect(sessionReply.mock.calls[1][1]).not.toContain('/custom/project/');
        expect(sessionReply.mock.calls[1][1]).toContain('final answer src/index.ts');
        expect(store.read(snapshot.intentId)).toMatchObject({ state: 'delivered', messageId: 'om_text_delivery' });
        expect(store.read(snapshot.intentId)?.transport?.msgType).toBe('text');
        expect(ledger.read({ larkAppId: ds.larkAppId, sessionId: output.sessionId, turnId: output.turnId })?.final?.messageId).toBe('om_text_delivery');
      } else {
        expect(sessionReply).toHaveBeenCalledTimes(2);
        expect(sessionReply.mock.calls[0][2]).toBe('interactive');
        expect(sessionReply.mock.calls[1][2]).toBe('text');
        expect(sessionReply.mock.calls[1][1]).not.toBe(sessionReply.mock.calls[0][1]);
        expect(store.read(snapshot.intentId)?.state).toBe('rejected');
        expect(ledger.read({ larkAppId: ds.larkAppId, sessionId: output.sessionId, turnId: output.turnId })?.publication).toBeUndefined();
      }
    } finally { store.close(); (config.session as any).dataDir = previousDir; rmSync(directory, { recursive: true, force: true }); }
  });

  // Feishu's write boundary judges every body; this stands in for it here.
  const providerBoundary = async (_root: string, body: string, kind: string, appId: string) => {
    prepareLocalAddressContent(body, kind, localAddressContextForBot(appId));
    return 'om_frozen_final';
  };
  // A Dashboard root is a host page only on the Dashboard's own port.
  const dashboardRoot = () => `${localHttpOrigin(config.dashboard.externalHost, config.dashboard.port)}/`;
  const dashboardPort = config.dashboard.port;
  const moveDashboard = () => { (config.dashboard as any).port = dashboardPort + 1; };

  it('replays a frozen handoff card whose Dashboard link was vetted before the Dashboard moved', async () => {
    const previousDir = config.session.dataDir;
    const directory = mkdtempSync(join(tmpdir(), 'handoff-host-link-'));
    (config.session as any).dataDir = directory;
    vi.stubEnv('HOME', directory);
    const store = new FinalOutputHandoffStore(directory, 'cli_test');
    try {
      const ds = makeDs(); ds.adoptedFrom = undefined; ds.larkAppId = 'cli_test'; ds.scope = 'thread';
      const output = { sessionId: ds.session.sessionId, turnId: 'om_host_link', lastUuid: 'host-link-native', content: 'final answer' };
      const snapshot = finalOutputSnapshot(ds.larkAppId, output);
      store.accept(snapshot, { mode: 'thread', rootMessageId: 'om_original_target' }, 'ou_original_requester');
      // The previous daemon froze a card with its Dashboard button and exited before writing it.
      const frozen = JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'final answer' },
        { tag: 'button', text: { tag: 'plain_text', content: 'Dashboard' }, behaviors: [{ type: 'open_url', default_url: dashboardRoot() }] }] } });
      const prior = store.claim(snapshot.intentId)!;
      store.freezeTransport(snapshot.intentId, prior.claim!, { content: frozen, msgType: 'interactive', providerUuid: 'frozen-final-uuid' });
      store.release(snapshot.intentId, prior.claim!, Date.now());
      moveDashboard();
      expect(() => prepareLocalAddressContent(frozen, 'interactive', localAddressContextForBot(ds.larkAppId))).toThrow(LocalAddressOutboundError);
      const sessionReply = vi.fn(providerBoundary);
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js');
      const host = new FinalOutputHandoffHost(store, {
        available: () => 'ready', error: vi.fn(), knownReceipt: () => undefined,
        deliver: (record, control) => {
          const context: any = { record, store, control, suppressed: false };
          return new Promise((resolve, reject) => __testOnly_deliverFinalOutput(ds, { type: 'final_output', ...output }, 'handoff-test', 0,
            (ok, id) => context.rejectedReason ? reject(new FinalOutputRejectedError(context.rejectedReason))
              : ok && id ? resolve({ messageId: id }) : reject(new Error('unconfirmed')),
            control.owns, record.target, undefined, undefined, undefined, context));
        },
      });
      const run = host.pump();
      await vi.advanceTimersByTimeAsync(100);
      await run;
      expect(sessionReply).toHaveBeenCalledOnce();
      expect(sessionReply.mock.calls[0][1]).toBe(frozen);
      expect(store.read(snapshot.intentId)).toMatchObject({ state: 'delivered', messageId: 'om_frozen_final' });
    } finally {
      (config.dashboard as any).port = dashboardPort; vi.unstubAllEnvs();
      store.close(); (config.session as any).dataDir = previousDir; rmSync(directory, { recursive: true, force: true });
    }
  });

  it('replays a frozen legacy final whose Dashboard link was vetted before the Dashboard moved', async () => {
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
    const ds = makeDs(); ds.larkAppId = 'cli_test';
    const home = mkdtempSync(join(tmpdir(), 'legacy-host-link-'));
    vi.stubEnv('HOME', home);
    let restarted = false;
    const sessionReply = vi.fn(async (root: string, body: string, kind: string, appId: string) => {
      if (!restarted) throw new Error('socket hang up');
      return providerBoundary(root, body, kind, appId);
    });
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const message = { ...finalOutputMsg(), sessionId: ds.session.sessionId };
    const journal = new OutputDeliveryJournal(config.session.dataDir, 'cli_test');
    try {
      const record = journal.accept(outputSnapshot('cli_test', message), { kind: 'im', context: { target: { mode: 'thread', rootMessageId: 'om_root' } }, chatId: ds.chatId, chatType: ds.chatType });
      const coordinator = new OutputDeliveryCoordinator(journal);
      const dashboardUrl = dashboardRoot();
      const withButton = (content: string) => {
        const card = JSON.parse(content);
        (card.body?.elements ?? card.elements).push({ tag: 'button', url: dashboardUrl });
        return JSON.stringify(card);
      };
      const attempt = (control: (control: any) => any) => coordinator.deliver(record, { owns: () => true, settled: vi.fn(), error: vi.fn(),
        process: (_record, base) => new Promise(resolve => deliver(ds, message, 'probe', 0,
          (ok, id) => resolve(ok ? { status: 'delivered', messageId: id! } : undefined), base.owns,
          { mode: 'thread', rootMessageId: 'om_root' }, undefined, undefined, undefined, undefined, control(base))) });
      // The previous daemon's card carried the Dashboard button; every write failed before it exited.
      const first = attempt(base => ({ ...base, freezeTransport: (key: string, proposed: any) => base.freezeTransport(key, { ...proposed, content: withButton(proposed.content) }) }));
      for (const ms of [0, 5_000, 15_000, 100]) await vi.advanceTimersByTimeAsync(ms);
      await first;
      expect(journal.read(record.id)?.state).toBe('blocked');
      moveDashboard(); restarted = true;
      await vi.advanceTimersByTimeAsync(6_000);
      const callsBefore = sessionReply.mock.calls.length;
      const second = attempt(base => base);
      await vi.advanceTimersByTimeAsync(100); await second;
      expect(sessionReply.mock.calls.length).toBe(callsBefore + 1);
      expect(sessionReply.mock.lastCall![1]).toContain(dashboardUrl);
      expect(journal.read(record.id)?.state).toBe('settled');
    } finally { (config.dashboard as any).port = dashboardPort; vi.unstubAllEnvs(); journal.close(); rmSync(home, { recursive: true, force: true }); }
  });

  it('patches a recovered legacy footer-only card with the zero-prompt body wakeup (review R3 replay)', async () => {
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
    const { buildCanonicalFinalReplyCard } = await import('../src/im/lark/md-card.js');
    const botOpenId = 'ou_legacy_replay_bot';
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.larkAppId = 'cli_test';
    ds.scope = 'thread';
    ds.session.promptInjection = 'none';
    ds.session.turnReplyContexts = { 'turn-1': {
      target: { mode: 'thread', rootMessageId: 'om_root' },
      replyTargetSenderOpenId: botOpenId, replyTargetSenderIsBot: true,
    } };
    getBot('cli_test').config.replyCardMode = 'legacy';
    let restarted = false;
    const sessionReply = vi.fn(async (root: string, body: string, kind: string, appId: string) => {
      if (!restarted) throw new Error('socket hang up');
      return providerBoundary(root, body, kind, appId);
    });
    const onZeroPromptFinal = vi.fn(async () => {});
    initWorkerPool({ sessionReply, onZeroPromptFinal, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    // Match the real updateMessage boundary: beforeWrite runs immediately before
    // the provider PATCH, which is where the durable effect records its start.
    updateMessageMock.mockImplementation(async (...args: any[]) => { await args[3]?.beforeWrite?.(); });
    const message = { ...finalOutputMsg(), sessionId: ds.session.sessionId };
    const journal = new OutputDeliveryJournal(config.session.dataDir, 'cli_test');
    try {
      const record = journal.accept(outputSnapshot('cli_test', message), {
        kind: 'im', context: { target: { mode: 'thread', rootMessageId: 'om_root' } }, chatId: ds.chatId, chatType: ds.chatType,
      });
      const coordinator = new OutputDeliveryCoordinator(journal);
      const oldFooterOnly = buildCanonicalFinalReplyCard({
        markdown: 'final answer', recipientOpenId: botOpenId, brand: 'botmux', locale: 'en',
      });
      const attempt = (control: (control: any) => any) => coordinator.deliver(record, { owns: () => true, settled: vi.fn(), error: vi.fn(),
        process: (_record, base) => new Promise(resolve => deliver(ds, message, 'probe', 0,
          (ok, id) => resolve(ok ? { status: 'delivered', messageId: id! } : undefined), base.owns,
          { mode: 'thread', rootMessageId: 'om_root' }, undefined, undefined, undefined, undefined, control(base))) });
      const first = attempt(base => ({ ...base,
        freezeTransport: (key: string, proposed: any) => base.freezeTransport(key, { ...proposed, content: oldFooterOnly }) }));
      for (const ms of [0, 5_000, 15_000, 100]) await vi.advanceTimersByTimeAsync(ms);
      await first;
      expect(journal.read(record.id)?.state).toBe('blocked');

      restarted = true;
      await vi.advanceTimersByTimeAsync(6_000);
      const second = attempt(base => base);
      await vi.advanceTimersByTimeAsync(100);
      await second;

      expect(journal.read(record.id)?.state).toBe('settled');
      const patch = updateMessageMock.mock.calls.find(call => call[1] === 'om_frozen_final');
      expect(patch).toBeDefined();
      expect(String(patch?.[2])).toContain(`<at id=${botOpenId}></at> final answer`);
      expect(onZeroPromptFinal).not.toHaveBeenCalled();
    } finally {
      journal.close();
    }
  });

  it('keeps a shutdown drain registration until an ordinary bridge final finishes delivery', async () => {
    let resolveReply!: (messageId: string) => void;
    const sessionReply = vi.fn(() => new Promise<string>(resolve => {
      resolveReply = resolve;
    }));
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', {
      ...finalOutputMsg(),
      sessionId: ds.session.sessionId,
    });
    await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledTimes(1));
    expect(ds.finalOutputDeliveriesInFlight?.size).toBe(1);

    resolveReply('om_reply');
    await vi.waitFor(() => {
      expect(ds.finalOutputDeliveriesInFlight).toBeUndefined();
    });
  });

  it('drops final_output whose worker sessionId does not match the daemon session', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });

    const ds = makeHermesDs();
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', {
      ...finalOutputMsg(),
      sessionId: 'sid-other-worker',
    });

    await vi.advanceTimersByTimeAsync(10);

    expect(sessionReply).not.toHaveBeenCalled();
    expect(ds.lastBridgeEmittedUuid).toBeUndefined();
  });

  it('clears a stuck limited state when a real answer is harvested after recovery', async () => {
    // Regression guard (adopt/bridge sessions): a structured rate-limit emit
    // parks ds in `limited`, but in-terminal recovery has no Lark turn / retry
    // button / kill to clear it. A harvested final_output is a definitive
    // self-heal signal, so it must clear the stale limit + drop 'limited'.
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });

    const ds = makeDs();
    ds.workerPort = 4321;
    ds.usageLimit = { limited: true, kind: 'rate', retryAtMs: Date.now() + 5 * 60_000, retryLabel: '5-10 min', retryReady: false };
    ds.lastScreenStatus = 'limited';
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', {
      ...finalOutputMsg(),
      sessionId: ds.session.sessionId,
    });
    await vi.waitFor(() => expect(sessionReply).toHaveBeenCalled());
    expect(ds.usageLimit).toBeUndefined();
    expect(ds.lastScreenStatus).not.toBe('limited');
    expect(sessionReply).toHaveBeenCalled();
  });

  it('marks message listener run preview replied when an explicit botmux send is observed', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });

    const run = createMessageListenerRunPreview('app_test', 'oc_chat', ['om_source']);
    const triggerId = 'mlrp_turn_explicit_send';
    markMessageListenerRunPreviewTriggered(run.runId, 'om_source', {
      action: 'queued',
      sessionId: 'sid-final-out',
      triggerId,
    });

    const ds = makeDs();
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', {
      type: 'explicit_reply_observed',
      turnId: triggerId,
      messageId: 'om_explicit_reply',
    } as any);

    const updated = getMessageListenerRunPreview(run.runId);
    expect(updated?.results[0]).toMatchObject({
      messageId: 'om_source',
      state: 'replied',
      sessionId: ds.session.sessionId,
      replyMessageId: 'om_explicit_reply',
    });
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('settles a silent listener test run on its terminal without a source reply', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const run = createMessageListenerRunPreview('app_test', 'oc_chat', ['om_source']);
    const triggerId = 'mlrp_turn_silent';
    markMessageListenerRunPreviewTriggered(run.runId, 'om_source', { sessionId: 'sid-final-out', triggerId });
    const ds = makeDs();
    ds.session.messageListenerRun = { sourceMessageId: 'om_source', replyMode: 'none' };
    ds.currentTurnId = triggerId;
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    (ds.worker as any).emit('message', { ...finalOutputMsg(), sessionId: ds.session.sessionId, turnId: triggerId });
    (ds.worker as any).emit('message', { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: triggerId, status: 'completed' });
    await vi.advanceTimersByTimeAsync(10);
    expect(getMessageListenerRunPreview(run.runId)?.results[0]).toMatchObject({ state: 'completed', ok: true });
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('marks the durable output journal of a silent listener turn as intentionally suppressed', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const triggerId = 'mlrp_turn_journal';
    const ds = makeDs();
    ds.session.messageListenerRun = { sourceMessageId: 'om_source', replyMode: 'none' };
    ds.currentTurnId = triggerId;
    ds.initConfig = { ...(ds.initConfig ?? {}), finalOutputHandoff: { version: 2 as const, token: 'tok-silent' } };
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    const base = { ...finalOutputMsg(), sessionId: ds.session.sessionId, turnId: triggerId };
    const snapshot = outputSnapshot(ds.larkAppId, base);
    (ds.worker as any).emit('message', {
      ...base,
      handoff: { version: 2 as const, token: 'tok-silent', id: snapshot.id, fingerprint: snapshot.fingerprint },
    });
    // The handoff processor settles through async coordinator/DB steps; flush
    // the microtask queue instead of asserting synchronously after emit.
    for (let i = 0; i < 5; i += 1) {
      await vi.advanceTimersByTimeAsync(1);
      await Promise.resolve();
    }
    const stored = outputDeliveryJournal(config.session.dataDir, ds.larkAppId).read(snapshot.id);
    expect(stored?.sink).toMatchObject({
      kind: 'suppressed',
      reason: 'silent_message_listener',
    });
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('records Hermes source binding and allows matching sourceHermesSessionId', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });

    const ds = makeHermesDs();
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', {
      type: 'bridge_source_session',
      bridge: 'hermes',
      sourceSessionId: 'hermes-A',
    });
    (ds.worker as any).emit('message', {
      ...finalOutputMsg(),
      sessionId: ds.session.sessionId,
      sourceHermesSessionId: 'hermes-A',
    });

    await vi.waitFor(() => expect(ds.lastBridgeEmittedUuid).toBe(SCOPED_DEDUPE_KEY));

    expect(ds.hermesBridgeSourceSessionIds).toEqual(new Set(['hermes-A']));
    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(ds.lastBridgeEmittedUuid).toBe(SCOPED_DEDUPE_KEY);
  });

  it('resets Hermes source authorization for a replacement worker and ignores stale bindings', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });

    const ds = makeHermesDs();
    const oldWorker = ds.worker as any;
    __testOnly_setupWorkerHandlers(ds, oldWorker);
    oldWorker.emit('message', {
      type: 'bridge_source_session',
      bridge: 'hermes',
      sourceSessionId: 'hermes-A',
    });
    expect(ds.hermesBridgeSourceSessionIds).toEqual(new Set(['hermes-A']));

    const replacementWorker = new EventEmitter() as any;
    replacementWorker.killed = false;
    replacementWorker.send = vi.fn();
    replacementWorker.kill = vi.fn();
    replacementWorker.pid = 100000;
    __testOnly_setupWorkerHandlers(ds, replacementWorker);
    ds.worker = replacementWorker;

    expect(ds.hermesBridgeSourceSessionIds).toBeUndefined();

    replacementWorker.emit('message', {
      ...finalOutputMsg(),
      sessionId: ds.session.sessionId,
      sourceHermesSessionId: 'hermes-A',
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(sessionReply).not.toHaveBeenCalled();

    oldWorker.emit('message', {
      type: 'bridge_source_session',
      bridge: 'hermes',
      sourceSessionId: 'hermes-A-late',
    });
    expect(ds.hermesBridgeSourceSessionIds).toBeUndefined();

    replacementWorker.emit('message', {
      type: 'bridge_source_session',
      bridge: 'hermes',
      sourceSessionId: 'hermes-C',
    });
    expect(ds.hermesBridgeSourceSessionIds).toEqual(new Set(['hermes-C']));
  });

  it('keeps old and rebound Hermes sources valid when one drain emits both turns', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });

    const ds = makeHermesDs();
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    // The worker was already bound to A. During one later drain it discovers
    // C's marker and sends that rebind before emitReadyCodexTurns forwards the
    // completed A turn followed by C's turn.
    (ds.worker as any).emit('message', {
      type: 'bridge_source_session',
      bridge: 'hermes',
      sourceSessionId: 'hermes-A',
    });
    (ds.worker as any).emit('message', {
      type: 'bridge_source_session',
      bridge: 'hermes',
      sourceSessionId: 'hermes-C',
    });
    (ds.worker as any).emit('message', {
      ...finalOutputMsg(),
      sessionId: ds.session.sessionId,
      sourceHermesSessionId: 'hermes-A',
      content: 'answer from A',
      lastUuid: 'uuid-A',
      turnId: 'turn-A',
    });
    (ds.worker as any).emit('message', {
      ...finalOutputMsg(),
      sessionId: ds.session.sessionId,
      sourceHermesSessionId: 'hermes-C',
      content: 'answer from C',
      lastUuid: 'uuid-C',
      turnId: 'turn-C',
    });

    await vi.advanceTimersByTimeAsync(10);

    expect(ds.hermesBridgeSourceSessionIds).toEqual(new Set(['hermes-A', 'hermes-C']));
    expect(sessionReply).toHaveBeenCalledTimes(2);
    expect(sessionReply.mock.calls[0][1]).toContain('answer from A');
    expect(sessionReply.mock.calls[1][1]).toContain('answer from C');
    expect(sessionReply.mock.calls.map(call => call[4])).toEqual(['turn-A', 'turn-C']);
  });

  it('drops Hermes final_output whose sourceHermesSessionId does not match the bound source', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });

    const ds = makeHermesDs();
    ds.hermesBridgeSourceSessionIds = new Set(['hermes-A']);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', {
      ...finalOutputMsg(),
      sessionId: ds.session.sessionId,
      sourceHermesSessionId: 'hermes-B',
    });

    await vi.advanceTimersByTimeAsync(10);

    expect(sessionReply).not.toHaveBeenCalled();
    expect(ds.lastBridgeEmittedUuid).toBeUndefined();
  });

  it('drops Hermes final_output with sourceHermesSessionId before daemon has a binding', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });

    const ds = makeHermesDs();
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', {
      ...finalOutputMsg(),
      sessionId: ds.session.sessionId,
      sourceHermesSessionId: 'hermes-A',
    });

    await vi.advanceTimersByTimeAsync(10);

    expect(sessionReply).not.toHaveBeenCalled();
    expect(ds.lastBridgeEmittedUuid).toBeUndefined();
  });

  it('drops Hermes final_output without sourceHermesSessionId after a source is bound', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });

    const ds = makeHermesDs();
    ds.hermesBridgeSourceSessionIds = new Set(['hermes-A']);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', {
      ...finalOutputMsg(),
      sessionId: ds.session.sessionId,
    });

    await vi.advanceTimersByTimeAsync(10);

    expect(sessionReply).not.toHaveBeenCalled();
    expect(ds.lastBridgeEmittedUuid).toBeUndefined();
  });

  it('does not apply the Hermes source guard after the session switches to another CLI', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });

    const ds = makeDs();
    ds.session.cliId = 'codex';
    ds.hermesBridgeSourceSessionIds = new Set(['hermes-A']);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', {
      ...finalOutputMsg(),
      sessionId: ds.session.sessionId,
    });

    await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledTimes(1));
    expect(ds.lastBridgeEmittedUuid).toBe(SCOPED_DEDUPE_KEY);
  });

  it('does not address daemon final-output footers to a known bot owner', async () => {
    writeFileSync(
      join(config.session.dataDir, 'bot-openids-app_test.json'),
      JSON.stringify({ Claude: 'ou_foreign_bot' }),
    );

    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });

    const ds = makeDs();
    ds.session.ownerOpenId = 'ou_foreign_bot';
    ds.ownerOpenId = 'ou_foreign_bot';

    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);

    await vi.advanceTimersByTimeAsync(10);

    expect(sessionReply).toHaveBeenCalledTimes(1);
    const cardJson = sessionReply.mock.calls[0][1] as string;
    expect(cardJson).toContain('[botmux](');
    expect(cardJson).not.toContain('<at id=ou_foreign_bot></at>');
  });

  describe('automatic reply footer recipients across delivery sources', () => {
    const target = { mode: 'thread', rootMessageId: 'om_root' } as const;

    // bindReportRoot stubs BOTMUX_CORE_ONLY so the dispatch binding secret lives
    // inside the fenced data dir (the non-core-only path anchors at
    // dirname(dataDir), whose parent can be owned by another user on shared
    // self-hosted runners and trip the secure-host ownership check).
    afterEach(() => { vi.unstubAllEnvs(); });

    it.each([
      { name: 'the exact reply target', expected: ['ou_requester'] },
      { name: 'a managed ordinary group turn', turnId: 'om_question', managedOrigin: true, expected: ['ou_requester'] },
      { name: 'a retained requester after the short index is pruned', pruned: true, expected: ['ou_requester'] },
      { name: 'a hidden footer', hiddenFooter: true, expected: ['ou_requester'] },
      { name: 'a missing requester', missing: true, expected: [] },
      { name: 'a bot requester', bot: true, expected: [] },
      { name: 'a cross-chat requester with a local delivery target', crossChat: true, expected: [] },
      { name: 'a scheduled result anchored to an old IM turn', turnId: 'schedule:job:run', managedOrigin: true, expected: [] },
      { name: 'a CLI scheduled result anchored to an old IM turn', turnId: 'scheduled-fire', managedOrigin: true, expected: [] },
    ])('uses turn-bound addressing for $name', async ({ expected, pruned, hiddenFooter, missing, bot, crossChat, turnId, managedOrigin }) => {
      const sessionReply = vi.fn().mockRejectedValueOnce(new Error('transient')).mockResolvedValue('om_reply');
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      vi.mocked(getBot).mockReturnValue({ ...getBot('app_test'), config: {
        ...getBot('app_test').config, cliId: 'codex', ...(hiddenFooter ? { replyFooterRecipients: false } : {}),
      } });
      const ds = makeDs();
      ds.adoptedFrom = undefined;
      ds.scope = 'chat';
      ds.session.ownerOpenId = 'ou_owner';
      ds.session.quoteTargetId = 'om_later';
      ds.session.quoteTargetSenderOpenId = 'ou_later';
      ds.session.turnReplyContexts = { om_question: {
        target, sourceMessageId: 'om_question', quoteTargetId: 'om_quoted', replyTargetSenderOpenId: 'ou_quoted',
        ...(pruned ? { requesterOpenId: 'ou_requester', requesterIsBot: false } : {}),
        ...(crossChat ? { crossChatOrigin: { sourceChatId: ds.chatId, followedChatId: 'oc_other', followedRootMessageId: 'om_other' } } : {}),
      } };
      ds.session.replyTargets = pruned || missing ? {} : { om_question: {
        updatedAt: new Date().toISOString(), rootMessageId: target.rootMessageId, senderOpenId: 'ou_requester',
        participants: [{ openId: 'ou_requester', isBot: bot === true }, { openId: 'ou_later', isBot: false }],
      } };
      const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
      const outputTurnId = turnId ?? 'om_later';
      if (managedOrigin) {
        ds.managedTurnOrigin = { turnId: outputTurnId, capability: 'test-turn-capability', preexistingProcessIdentities: [] };
      }
      deliver(ds, { ...finalOutputMsg(), turnId: outputTurnId, replyTurnId: 'om_question' }, 'tag', 0);
      await vi.advanceTimersByTimeAsync(0);
      ds.session.replyTargets = {};
      ds.session.turnReplyContexts = {};
      ds.managedTurnOrigin = undefined;
      await vi.advanceTimersByTimeAsync(5000);

      expect(sessionReply).toHaveBeenCalledTimes(2);
      for (const call of sessionReply.mock.calls) {
        expect(call[4]).toBe('om_question');
        expect(call[5]?.replyTarget).toEqual(target);
        expect([...String(call[1]).matchAll(/<at id=(ou_\w+)><\/at>/g)].map(match => match[1])).toEqual(expected);
        if (hiddenFooter) expectBodyOnlyMention(String(call[1]), 'ou_requester');
      }
    });

    it.each([
      { shape: 'persisted coarse false', hiddenFooter: false },
      { shape: 'persisted coarse false', hiddenFooter: true },
      { shape: 'legacy open id only', hiddenFooter: false },
      { shape: 'legacy open id only', hiddenFooter: true },
      { shape: 'restored output control', hiddenFooter: false },
      { shape: 'restored output control', hiddenFooter: true },
    ] as const)('keeps an unknown ordinary requester out of automatic mentions: $shape, hiddenFooter=$hiddenFooter',
      async ({ shape, hiddenFooter }) => {
        const sessionReply = vi.fn(async () => 'om_reply');
        initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
        vi.mocked(getBot).mockReturnValue({ ...getBot('app_test'), config: {
          ...getBot('app_test').config, cliId: 'codex', ...(hiddenFooter ? { replyFooterRecipients: false } : {}),
        } });
        const ds = makeDs();
        ds.adoptedFrom = undefined;
        ds.scope = 'chat';
        ds.session.ownerOpenId = 'ou_owner';
        ds.session.quoteTargetId = 'om_later';
        ds.session.quoteTargetSenderOpenId = 'ou_later';
        const openId = 'ou_unknown_requester';
        let control: any;
        if (shape === 'persisted coarse false') {
          ds.session.turnReplyContexts = { om_unknown: {
            target, requesterOpenId: openId, quoteTargetId: 'om_unknown',
            replyTargetSenderOpenId: openId, replyTargetSenderIsBot: false,
          } };
          ds.session.replyTargets = { om_unknown: {
            updatedAt: new Date().toISOString(), senderOpenId: openId, participants: [{ openId }],
          } };
        } else if (shape === 'legacy open id only') {
          ds.session.turnReplyContexts = { om_unknown: { target, requesterOpenId: openId } };
          ds.session.replyTargets = {};
        } else {
          ds.session.turnReplyContexts = {};
          ds.session.replyTargets = {};
          control = {
            record: { sink: { kind: 'im', context: {
              target, requesterOpenId: openId, replyTargetSenderOpenId: openId, replyTargetSenderIsBot: false,
            }, chatId: ds.chatId, chatType: ds.chatType } },
            owns: () => true,
            freezeTransport: (_key: string, proposed: unknown) => proposed,
            effect: vi.fn(),
          };
        }
        const { logger } = await import('../src/utils/logger.js');
        const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
        try {
          const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
          deliver(ds, { ...finalOutputMsg(), turnId: 'om_unknown' }, 'unknown-requester', 0,
            undefined, control?.owns, target, undefined, undefined, undefined, undefined, control);
          await vi.advanceTimersByTimeAsync(10);

          expect(sessionReply).toHaveBeenCalledOnce();
          const card = String(sessionReply.mock.calls[0][1]);
          expect(card).not.toContain(`<at id=${openId}></at>`);
          // The process-wide logger can also receive a late journal warning
          // from another turn. Count every warning for this exact turn.
          expect(warn.mock.calls.filter(([message]) => String(message).includes('om_unknown'))).toHaveLength(1);
        } finally { warn.mockRestore(); }
      });

    it.each([
      { name: 'a final in the original followed thread', kind: 'final', root: 'om_followed', attempt: 2, suppress: true },
      { name: 'a final in a different thread', kind: 'final', root: 'om_other', attempt: 2, suppress: false },
      { name: 'a final from an earlier attempt', kind: 'final', root: 'om_followed', attempt: 1, suppress: false },
      { name: 'a progress send in the followed thread', kind: 'progress', root: 'om_followed', attempt: 2, suppress: false },
    ] as const)('deduplicates a followed-thread final after $name only when it answered this attempt', async ({ kind, root, attempt, suppress }) => {
      const ds = makeDs();
      ds.adoptedFrom = undefined;
      ds.session.turnReplyContexts = { om_question: {
        target, requesterOpenId: 'ou_requester', requesterIsBot: false,
        crossChatOrigin: { sourceChatId: ds.chatId, followedChatId: 'oc_followed', followedRootMessageId: 'om_followed' },
      } };
      const ledger = new TurnSendLedger(config.session.dataDir);
      await ledger.execute({ larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId: 'om_question', dispatchAttempt: attempt },
        kind, 'explicit reply', async () => 'om_explicit', { marker: {
          content: 'explicit reply', responseKind: kind, deliveryKind: 'detoured_send', targetChatId: 'oc_followed', targetRootMessageId: root,
        } });
      const sessionReply = vi.fn(async () => 'om_transcript');
      const onComplete = vi.fn();
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
      deliver(ds, { ...finalOutputMsg(), turnId: 'om_question', dispatchAttempt: 2 }, 'tag', 0, onComplete);
      await vi.waitFor(() => expect(onComplete).toHaveBeenCalledWith(true, suppress ? 'om_explicit' : 'om_transcript'));

      expect(sessionReply).toHaveBeenCalledTimes(suppress ? 0 : 1);
    });

    describe('adversarial followed-thread checkpoints', () => {
      const turnId = 'om_followed_turn';
      const chatId = 'oc_followed';
      const rootMessageId = 'om_followed';
      const messageId = 'om_explicit';
      const crossChatOrigin = { sourceChatId: 'oc_chat', followedChatId: chatId, followedRootMessageId: rootMessageId };
      function probeSession() {
        const ds = makeDs();
        ds.adoptedFrom = undefined;
        ds.session.turnReplyContexts = { [turnId]: {
          target, requesterOpenId: 'ou_requester', requesterIsBot: false, crossChatOrigin,
        } };
        return ds;
      }
      const explicitMarker = {
        content: 'explicit reply', responseKind: 'final' as const, deliveryKind: 'detoured_send' as const,
        targetChatId: chatId, targetRootMessageId: rootMessageId,
      };
      const keyFor = (ds: DaemonSession, dispatchAttempt: number) => ({
        larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId, dispatchAttempt,
      });
      const automatic = { ...finalOutputMsg(), turnId, dispatchAttempt: 2 };
      const usingReply = (sessionReply = vi.fn(async (..._args: any[]) => 'om_transcript')) => {
        initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
        return sessionReply;
      };

      it('suppresses automatic output when current receipt lands before its queued first provider effect', async () => {
        const ds = probeSession();
        const sessionReply = usingReply();
        const onComplete = vi.fn();
        const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
        deliver(ds, automatic, 'probe', 0, onComplete);
        await new TurnSendLedger(config.session.dataDir).execute(
          keyFor(ds, 2), 'final', 'explicit reply', async () => messageId, { marker: explicitMarker },
        );
        await vi.advanceTimersByTimeAsync(10);
        expect({ sends: sessionReply.mock.calls.length, complete: onComplete.mock.calls })
          .toEqual({ sends: 0, complete: [[true, messageId]] });
      });

      it.each(['delivered', 'rejected'])('waits for an explicit provider response that is eventually %s', async outcome => {
        const ds = probeSession();
        const sessionReply = usingReply();
        const onComplete = vi.fn();
        const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
        let completeProvider!: (id: string) => void;
        let rejectProvider!: (error: Error) => void;
        let started!: () => void;
        const start = new Promise<void>(resolve => { started = resolve; });
        const ledger = new TurnSendLedger(config.session.dataDir);
        const write = ledger.execute(keyFor(ds, 2), 'final', 'explicit reply',
          () => { started(); return new Promise<string>((resolve, reject) => { completeProvider = resolve; rejectProvider = reject; }); },
          { marker: explicitMarker, fenced: true, noSideEffect: () => true }).catch(error => error);
        await start;
        deliver(ds, automatic, 'probe', 0, onComplete);
        await vi.advanceTimersByTimeAsync(25_000);
        expect(sessionReply).not.toHaveBeenCalled();
        expect(onComplete).not.toHaveBeenCalled();
        if (outcome === 'delivered') completeProvider(messageId);
        else rejectProvider(new Error('Explicit provider rejected the request'));
        await write;
        const expectedMessageId = outcome === 'delivered' ? messageId : 'om_transcript';
        await vi.advanceTimersByTimeAsync(1_000);
        await vi.waitFor(() => expect(onComplete).toHaveBeenCalledWith(true, expectedMessageId));
        expect(sessionReply).toHaveBeenCalledTimes(outcome === 'delivered' ? 0 : 1);
      });

      it.each([false, true])('deduplicates a restored primary while attachment completion is %s', async attachmentsComplete => {
        const ds = probeSession();
        const ledger = new TurnSendLedger(config.session.dataDir);
        const key = keyFor(ds, 2);
        await ledger.execute(key, 'final', 'explicit reply + attachment', async () => messageId,
          { marker: { ...explicitMarker, attachmentsExpected: 1 } });
        const { upsertBridgeReplyMarker } = await import('../src/services/bridge-reply-marker.js');
        if (attachmentsComplete) upsertBridgeReplyMarker({ dataDir: config.session.dataDir, sessionId: key.sessionId,
          turnId, dispatchAttempt: 2, sentAtMs: Date.now(), ...explicitMarker,
          messageId, attachmentsExpected: 1,
          deliveryReceipt: { status: 'delivered', messages: [{ messageId, kind: 'primary' },
            { messageId: 'om_attachment', kind: 'attachment' }] },
        });
        expect(ledger.readFinalForAttempt(key)?.marker?.deliveryReceipt).toBeUndefined();
        const sessionReply = usingReply();
        const onComplete = vi.fn();
        const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
        deliver(probeSession(), automatic, 'probe', 0, onComplete);
        await vi.advanceTimersByTimeAsync(10);
        expect({ sends: sessionReply.mock.calls.length, complete: onComplete.mock.calls })
          .toEqual({ sends: 0, complete: [[true, messageId]] });
      });

      it('preserves the followed-thread origin when retry outlives its context index', async () => {
        const ds = probeSession();
        const sessionReply = usingReply(vi.fn().mockRejectedValueOnce(new Error('transient')).mockResolvedValue('om_transcript'));
        const onComplete = vi.fn();
        const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
        deliver(ds, automatic, 'probe', 0, onComplete);
        await vi.advanceTimersByTimeAsync(10);
        expect(sessionReply).toHaveBeenCalledTimes(1);
        await new TurnSendLedger(config.session.dataDir).execute(
          keyFor(ds, 2), 'final', 'explicit reply', async () => messageId, { marker: explicitMarker },
        );
        ds.session.turnReplyContexts = {};
        ds.session.replyTargets = {};
        await vi.advanceTimersByTimeAsync(20_000);
        expect({ sends: sessionReply.mock.calls.length, complete: onComplete.mock.calls })
          .toEqual({ sends: 1, complete: [[true, messageId]] });
      });

      it.each([false, true])('keeps a persisted cross-chat requester out of the local final, zero-injection=%s', async zeroPrompt => {
        const ds = probeSession();
        if (zeroPrompt) ds.session.promptInjection = 'none';
        const sessionReply = usingReply();
        const output = { ...automatic, sessionId: ds.session.sessionId };
        const sink = { kind: 'im' as const, context: ds.session.turnReplyContexts![turnId],
          chatId: ds.chatId, chatType: ds.chatType };
        const journal = new OutputDeliveryJournal(config.session.dataDir, ds.larkAppId);
        try {
          const record = journal.accept(outputSnapshot(ds.larkAppId, output), sink);
          ds.session.turnReplyContexts = {};
          const coordinator = new OutputDeliveryCoordinator(journal);
          const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
          const run = coordinator.deliver(record, { owns: () => true, process: (_record, control) =>
            new Promise(resolve => { deliver(ds, output, 'probe', 0,
              (ok, id) => resolve(ok ? { status: 'delivered', messageId: id } : undefined), control.owns,
              target, undefined, undefined, undefined, undefined, control); }), settled: vi.fn(), error: vi.fn() });
          await vi.advanceTimersByTimeAsync(100);
          await run;
          expect(sessionReply).toHaveBeenCalledTimes(1);
          expect(sessionReply.mock.calls[0][1]).not.toContain('<at id=ou_requester></at>');
        } finally { journal.close(); }
      });

      it('cancels scheduled output after an operator closes the session', async () => {
        const ds = probeSession();
        const sessionReply = usingReply();
        const onComplete = vi.fn();
        const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
        deliver(ds, automatic, 'probe', 0, onComplete);
        ds.session.status = 'closed';
        await vi.advanceTimersByTimeAsync(20_000);
        expect({ sends: sessionReply.mock.calls.length, complete: onComplete.mock.calls })
          .toEqual({ sends: 0, complete: [[true]] });
      });
    });

    it.each([
      { source: 'bot handoff actor', isBot: true },
      { source: 'human handoff actor', isBot: false },
    ])('filters only bot recipients for a $source', async ({ isBot }) => {
      const actorOpenId = isBot ? 'ou_handoff_bot' : 'ou_handoff_human';
      const sessionReply = vi.fn(async () => 'om_reply');
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs();
      ds.adoptedFrom = undefined;
      ds.larkAppId = 'cli_test';
      ds.scope = 'thread';
      ds.session.turnReplyContexts = { om_handoff: {
        target, requesterOpenId: actorOpenId, requesterIsBot: isBot,
      } };
      const output = { sessionId: ds.session.sessionId, turnId: 'om_handoff', lastUuid: 'handoff-native', content: 'final answer' };
      const store = new FinalOutputHandoffStore(config.session.dataDir, ds.larkAppId);
      try {
        store.accept(finalOutputSnapshot(ds.larkAppId, output), target, actorOpenId);
        const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
        const host = new FinalOutputHandoffHost(store, {
          available: () => 'ready', error: vi.fn(), knownReceipt: () => undefined,
          deliver: (record, control) => {
            const handoff: any = { record, store, control, suppressed: false };
            return new Promise((resolve, reject) => deliver(ds, { type: 'final_output', ...output }, 'tag', 0,
              (ok, messageId) => ok && messageId ? resolve({ messageId }) : reject(new Error('unconfirmed')),
              control.owns, record.target, undefined, undefined, { omitImages: true }, handoff));
          },
        });
        const run = host.pump();
        await vi.advanceTimersByTimeAsync(100);
        await run;

        expect(sessionReply).toHaveBeenCalledOnce();
        const card = String(sessionReply.mock.calls[0][1]);
        expect(card).toContain('final answer');
        expect(card.includes(`<at id=${actorOpenId}></at>`)).toBe(!isBot);
      } finally { store.close(); }
    });

    it('suppresses a bot owner from its sender flag even without a registry entry', async () => {
      const sessionReply = vi.fn(async () => 'om_reply');
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs();
      ds.adoptedFrom = undefined;
      ds.session.ownerOpenId = 'ou_flagged_bot_owner';
      ds.session.quoteTargetSenderOpenId = 'ou_flagged_bot_owner';
      ds.session.quoteTargetSenderIsBot = true;
      const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js') as any;
      deliver(ds, finalOutputMsg(), 'tag', 0);
      await vi.advanceTimersByTimeAsync(10);

      expect(sessionReply).toHaveBeenCalledOnce();
      expect(String(sessionReply.mock.calls[0][1])).not.toContain('<at id=ou_flagged_bot_owner></at>');
    });

    it.each([
      {
        name: 'requester bot flag',
        context: { target, requesterOpenId: 'ou_output_bot', requesterIsBot: true },
      },
      {
        name: 'reply-target bot flag',
        context: { target, replyTargetSenderOpenId: 'ou_output_bot', replyTargetSenderIsBot: true },
      },
      {
        name: 'app-scoped known-bot registry fallback',
        context: { target, requesterOpenId: 'ou_output_bot' },
        registerBot: true,
      },
      {
        name: 'human requester',
        context: { target, requesterOpenId: 'ou_output_human', requesterIsBot: false },
        human: true,
      },
    ])('applies bot filtering to outputControl: $name', async ({ context, registerBot, human }) => {
      const openId = context.requesterOpenId ?? context.replyTargetSenderOpenId!;
      if (registerBot) {
        writeFileSync(join(config.session.dataDir, 'bot-openids-app_test.json'), JSON.stringify({ Caller: openId }));
      }
      const sessionReply = vi.fn(async () => 'om_reply');
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs();
      ds.adoptedFrom = undefined;
      const control = {
        record: { sink: { kind: 'im', context, chatId: ds.chatId, chatType: ds.chatType } },
        owns: () => true,
        freezeTransport: (_key: string, proposed: unknown) => proposed,
        effect: vi.fn(),
      };
      const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js') as any;
      deliver(ds, finalOutputMsg(), 'tag', 0, undefined, control.owns, target,
        undefined, undefined, undefined, undefined, control);
      await vi.advanceTimersByTimeAsync(10);

      expect(sessionReply).toHaveBeenCalledOnce();
      const card = String(sessionReply.mock.calls[0][1]);
      expect(card).toContain('final answer');
      expect(card.includes(`<at id=${openId}></at>`)).toBe(human === true);
    });

    it.each([
      { source: 'bot imOrigin sender', isBot: true },
      { source: 'human imOrigin sender', isBot: false },
    ])('filters only bot recipients for a $source', async ({ isBot }) => {
      const replyTargetSenderOpenId = isBot ? 'ou_origin_bot' : 'ou_origin_human';
      if (isBot) {
        writeFileSync(join(config.session.dataDir, 'bot-openids-app_test.json'), JSON.stringify({ Caller: replyTargetSenderOpenId }));
      }
      const sessionReply = vi.fn(async () => 'om_reply');
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs();
      ds.adoptedFrom = undefined;
      ds.scope = 'chat';
      ds.session.scope = 'chat';
      const origin = {
        listenerAppId: 'listener-app', meetingId: 'meeting-footer', memberId: 'member-footer', memberEpoch: 1,
        agentAppId: 'app_test', ownerBootId: 'owner-boot', ownerEpoch: 1,
        membershipGeneration: 1, sinkOwnerGeneration: 1,
        receiverSessionId: ds.session.sessionId, larkMessageId: 'om_origin_turn', replyTargetSenderOpenId,
      };
      expect(applyVcMeetingMemberProjection(config.session.dataDir, {
        ...origin, role: 'minutes', status: 'active', responseMode: 'silent',
        capabilities: ['meeting.read'], ownedSinks: [], joinedAtIngestSeq: 0, outputChatId: ds.chatId,
      })).toMatchObject({ ok: true });
      ds.session.vcMeetingImTurnOrigins = { om_origin_turn: origin };
      if (!isBot) {
        // Current real ingress persists exact tri-state evidence for this turn.
        // Legacy open-id-only rows stay unknown and are covered by the silent cases above.
        ds.session.turnReplyContexts = { om_origin_turn: {
          target, requesterOpenId: replyTargetSenderOpenId, requesterIsBot: false,
        } };
      }
      const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js') as any;
      deliver(ds, { ...finalOutputMsg(), turnId: 'om_origin_turn' }, 'tag', 0);
      await vi.advanceTimersByTimeAsync(10);

      expect(sessionReply).toHaveBeenCalledOnce();
      const card = String(sessionReply.mock.calls[0][1]);
      expect(card).toContain('final answer');
      expect(card.includes(`<at id=${replyTargetSenderOpenId}></at>`)).toBe(!isBot);
    });

    it('zero-prompt outputControl bot requester keeps the body @ and the report stays suppressed (review R1 #1)', async () => {
      const botOpenId = 'ou_zero_control_bot';
      const onZeroPromptFinal = vi.fn(async () => {});
      const sessionReply = vi.fn(async () => 'om_reply');
      initWorkerPool({ sessionReply, onZeroPromptFinal, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs();
      ds.adoptedFrom = undefined;
      ds.session.promptInjection = 'none';
      ds.session.replyTargets = { 'turn-1': {
        updatedAt: new Date().toISOString(), senderOpenId: botOpenId,
        participants: [{ openId: botOpenId, isBot: true }],
      } };
      const control = {
        record: { sink: { kind: 'im', context: { target, requesterOpenId: botOpenId, requesterIsBot: true }, chatId: ds.chatId, chatType: ds.chatType } },
        owns: () => true,
        freezeTransport: (_key: string, proposed: unknown) => proposed,
        effect: vi.fn(),
      };
      const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js') as any;
      deliver(ds, finalOutputMsg(), 'tag', 0, undefined, control.owns, target,
        undefined, undefined, undefined, undefined, control);
      await vi.advanceTimersByTimeAsync(10);

      expect(sessionReply).toHaveBeenCalledOnce();
      const card = String(sessionReply.mock.calls[0][1]);
      expect(card.match(new RegExp(`<at id=${botOpenId}></at>`, 'g'))).toHaveLength(1);
      expectBodyOnlyMention(card, botOpenId);
      // The card's real body @ is the delivery channel; the extra dispatch report must not fire.
      expect(onZeroPromptFinal).not.toHaveBeenCalled();
    });

    it('zero-prompt owner delivery keeps the HTTP return path when no card carries the body @', async () => {
      const botOpenId = 'ou_zero_owner_bot';
      const onZeroPromptFinal = vi.fn(async () => {});
      initWorkerPool({ sessionReply: vi.fn(async () => 'om_bot_should_not_exist'), onZeroPromptFinal, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs();
      ds.adoptedFrom = undefined;
      ds.session.promptInjection = 'none';
      ds.session.replyTargets = { 'turn-1': {
        updatedAt: new Date().toISOString(), senderOpenId: botOpenId, substituteOwnerDelivery: true,
        participants: [{ openId: botOpenId, isBot: true }],
      } };
      vi.mocked(getBot).mockReturnValue({
        config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code', substituteMode: { replyAsOwner: true } },
        resolvedAllowedUsers: [], botOpenId: 'ou_bot', botName: 'TestBot',
      } as any);
      substituteOwnerMocks.send.mockResolvedValue({ messageId: 'om_owner', pluginId: 'generic_bridge' });
      const control = {
        record: { sink: { kind: 'im', context: { target, requesterOpenId: botOpenId, requesterIsBot: true }, chatId: ds.chatId, chatType: ds.chatType } },
        owns: () => true,
        freezeTransport: (_key: string, proposed: unknown) => proposed,
        effect: (_key: string, dispatch: (hooks: any) => unknown) => dispatch({
          beforeProviderEffect: vi.fn(), providerRequestStarted: vi.fn(), providerRequestNotDelivered: vi.fn(),
        }),
      };
      const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js') as any;
      deliver(ds, finalOutputMsg(), 'tag', 0, undefined, control.owns, target,
        undefined, undefined, undefined, undefined, control);
      await vi.advanceTimersByTimeAsync(10);

      expect(substituteOwnerMocks.send).toHaveBeenCalledOnce();
      expect(onZeroPromptFinal).toHaveBeenCalledWith(ds, {
        turnId: 'turn-1', content: 'final answer', dispatchRoot: 'om_root',
      });
    });

    it('zero-prompt handoff to a bot actor keeps the body @ via the real handoff host (review R1 #1)', async () => {
      const actorOpenId = 'ou_zero_handoff_bot';
      const onZeroPromptFinal = vi.fn(async () => {});
      const sessionReply = vi.fn(async () => 'om_reply');
      initWorkerPool({ sessionReply, onZeroPromptFinal, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs();
      ds.adoptedFrom = undefined;
      ds.larkAppId = 'app_test';
      ds.scope = 'thread';
      ds.session.scope = 'thread';
      ds.session.promptInjection = 'none';
      ds.session.turnReplyContexts = { om_handoff: {
        target,
        requesterOpenId: actorOpenId, requesterIsBot: true,
        replyTargetSenderOpenId: actorOpenId, replyTargetSenderIsBot: true,
      } };
      const output = { sessionId: ds.session.sessionId, turnId: 'om_handoff', lastUuid: 'handoff-native', content: 'final answer' };
      const store = new FinalOutputHandoffStore(config.session.dataDir, ds.larkAppId);
      try {
        store.accept(finalOutputSnapshot(ds.larkAppId, output), target, actorOpenId);
        const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js') as any;
        const host = new FinalOutputHandoffHost(store, {
          available: () => 'ready', error: vi.fn(), knownReceipt: () => undefined,
          deliver: (record, control) => {
            const handoff: any = { record, store, control, suppressed: false };
            return new Promise((resolve, reject) => deliver(ds, { type: 'final_output', ...output }, 'tag', 0,
              (ok, messageId) => ok && messageId ? resolve({ messageId }) : reject(new Error('unconfirmed')),
              control.owns, record.target, undefined, undefined, { omitImages: true }, handoff));
          },
        });
        const run = host.pump();
        await vi.advanceTimersByTimeAsync(100);
        await run;

        expect(sessionReply).toHaveBeenCalledOnce();
        const card = String(sessionReply.mock.calls[0][1]);
        expect(card.match(new RegExp(`<at id=${actorOpenId}></at>`, 'g'))).toHaveLength(1);
        expectBodyOnlyMention(card, actorOpenId);
        expect(onZeroPromptFinal).not.toHaveBeenCalled();
      } finally { store.close(); }
    });

    it('runner CLI keeps the dispatcher body @ when an outputControl bot requester exists (review R1 #2)', async () => {
      const botOpenId = 'ou_runner_control_bot';
      const sessionReply = vi.fn(async () => 'om_reply');
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs();
      ds.session.cliId = 'mira';
      ds.session.ownerOpenId = undefined;
      ds.ownerOpenId = undefined;
      const control = {
        record: { sink: { kind: 'im', context: { target, requesterOpenId: botOpenId, requesterIsBot: true }, chatId: ds.chatId, chatType: ds.chatType } },
        owns: () => true,
        freezeTransport: (_key: string, proposed: unknown) => proposed,
        effect: vi.fn(),
      };
      const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js') as any;
      deliver(ds, finalOutputMsg(), 'tag', 0, undefined, control.owns, target,
        undefined, undefined, undefined, undefined, control);
      await vi.advanceTimersByTimeAsync(10);

      expect(sessionReply).toHaveBeenCalledOnce();
      const card = String(sessionReply.mock.calls[0][1]);
      expect(card.match(new RegExp(`<at id=${botOpenId}></at>`, 'g'))).toHaveLength(1);
      expectBodyOnlyMention(card, botOpenId);
    });

    it('runner restores the dispatcher body @ from persisted bot flags when the registry lacks the owner (review R1 #3)', async () => {
      const flagged = 'ou_flagged_bot_owner';
      writeFileSync(join(config.session.dataDir, 'bot-openids-app_test.json'), JSON.stringify({}));
      const sessionReply = vi.fn(async () => 'om_reply');
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs();
      ds.session.cliId = 'mira';
      ds.session.ownerOpenId = flagged;
      ds.ownerOpenId = flagged;
      ds.session.creatorOpenId = flagged;
      ds.session.quoteTargetSenderOpenId = flagged;
      ds.session.quoteTargetSenderIsBot = true;
      const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js') as any;
      deliver(ds, finalOutputMsg(), 'tag', 0);
      await vi.advanceTimersByTimeAsync(10);

      expect(sessionReply).toHaveBeenCalledOnce();
      const card = String(sessionReply.mock.calls[0][1]);
      expect(card.match(new RegExp(`<at id=${flagged}></at>`, 'g'))).toHaveLength(1);
      expectBodyOnlyMention(card, flagged);
    });

    it.each([
      { registry: 'empty' },
      { registry: 'corrupt' },
    ])('runner Mira keeps an openId-only requester in the body when bot registry evidence is $registry (review R2 #2)', async ({ registry }) => {
      const botOpenId = 'ou_r2_unknown_registry_bot';
      const dataDir = mkdtempSync(join(tmpdir(), 'botmux-pr4584-r2-'));
      const previousDataDir = config.session.dataDir;
      try {
        config.session.dataDir = dataDir;
        writeFileSync(join(dataDir, 'bots-info.json'), registry === 'corrupt' ? '{not valid json' : '[]');
        writeFileSync(join(dataDir, 'bot-openids-app_test.json'), JSON.stringify({}));
        const sessionReply = vi.fn(async () => 'om_reply');
        initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
        const ds = makeDs();
        ds.session.cliId = 'mira';
        ds.session.ownerOpenId = undefined;
        ds.ownerOpenId = undefined;
        const control = {
          record: { sink: { kind: 'im', context: { target, requesterOpenId: botOpenId }, chatId: ds.chatId, chatType: ds.chatType } },
          owns: () => true,
          freezeTransport: (_key: string, proposed: unknown) => proposed,
          effect: vi.fn(),
        };
        const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js') as any;
        deliver(ds, finalOutputMsg(), 'tag', 0, undefined, control.owns, target,
          undefined, undefined, undefined, undefined, control);
        await vi.advanceTimersByTimeAsync(10);

        expect(sessionReply).toHaveBeenCalledOnce();
        const card = String(sessionReply.mock.calls[0][1]);
        expect(card.match(new RegExp(`<at id=${botOpenId}></at>`, 'g'))).toHaveLength(1);
        expectBodyOnlyMention(card, botOpenId);
      } finally {
        config.session.dataDir = previousDataDir;
        rmSync(dataDir, { recursive: true, force: true });
      }
    });

    it('zero-prompt keeps an openId-only requester in the body when registry evidence is missing (review R2 #2)', async () => {
      const botOpenId = 'ou_r2_zero_unknown_bot';
      const dataDir = mkdtempSync(join(tmpdir(), 'botmux-pr4584-r2-'));
      const previousDataDir = config.session.dataDir;
      try {
        config.session.dataDir = dataDir;
        writeFileSync(join(dataDir, 'bots-info.json'), '[]');
        writeFileSync(join(dataDir, 'bot-openids-app_test.json'), JSON.stringify({}));
        const onZeroPromptFinal = vi.fn(async () => {});
        const sessionReply = vi.fn(async () => 'om_reply');
        initWorkerPool({ sessionReply, onZeroPromptFinal, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
        const ds = makeDs();
        ds.adoptedFrom = undefined;
        ds.session.promptInjection = 'none';
        const control = {
          record: { sink: { kind: 'im', context: { target, requesterOpenId: botOpenId }, chatId: ds.chatId, chatType: ds.chatType } },
          owns: () => true,
          freezeTransport: (_key: string, proposed: unknown) => proposed,
          effect: vi.fn(),
        };
        const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js') as any;
        deliver(ds, finalOutputMsg(), 'tag', 0, undefined, control.owns, target,
          undefined, undefined, undefined, undefined, control);
        await vi.advanceTimersByTimeAsync(10);

        expect(sessionReply).toHaveBeenCalledOnce();
        const card = String(sessionReply.mock.calls[0][1]);
        expect(card.match(new RegExp(`<at id=${botOpenId}></at>`, 'g'))).toHaveLength(1);
        expectBodyOnlyMention(card, botOpenId);
      } finally {
        config.session.dataDir = previousDataDir;
        rmSync(dataDir, { recursive: true, force: true });
      }
    });

    it('direct zero-prompt unknown initiator gets exactly one body delivery (review R3 #3)', async () => {
      const botOpenId = 'ou_r3_direct_unknown_bot';
      writeFileSync(join(config.session.dataDir, 'bots-info.json'), '[]');
      writeFileSync(join(config.session.dataDir, 'bot-openids-app_test.json'), '{}');
      const onZeroPromptFinal = vi.fn(async () => {});
      const sessionReply = vi.fn(async () => 'om_reply');
      initWorkerPool({ sessionReply, onZeroPromptFinal, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs();
      ds.adoptedFrom = undefined;
      ds.session.promptInjection = 'none';
      ds.session.turnReplyContexts = { 'turn-1': { target, replyTargetSenderOpenId: botOpenId } };
      const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js') as any;
      deliver(ds, finalOutputMsg(), 'tag', 0);
      await vi.advanceTimersByTimeAsync(2000);

      expect(sessionReply).toHaveBeenCalledOnce();
      const card = String(sessionReply.mock.calls[0][1]);
      expectBodyOnlyMention(card, botOpenId);
      expect(onZeroPromptFinal).not.toHaveBeenCalled();
    });

    it('zero-prompt imOrigin bot requester gets exactly one body delivery (review R3 #4)', async () => {
      const botOpenId = 'ou_r3_origin_bot';
      const onZeroPromptFinal = vi.fn(async () => {});
      const sessionReply = vi.fn(async () => 'om_reply');
      initWorkerPool({ sessionReply, onZeroPromptFinal, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs();
      ds.adoptedFrom = undefined;
      ds.scope = 'chat';
      ds.session.scope = 'chat';
      ds.session.promptInjection = 'none';
      ds.session.turnReplyContexts = { om_origin_r3: {
        target, replyTargetSenderOpenId: botOpenId, replyTargetSenderIsBot: true,
      } };
      const origin = {
        listenerAppId: 'listener-app', meetingId: 'meeting-r3', memberId: 'member-r3', memberEpoch: 1,
        agentAppId: 'app_test', ownerBootId: 'owner-boot', ownerEpoch: 1,
        membershipGeneration: 1, sinkOwnerGeneration: 1,
        receiverSessionId: ds.session.sessionId, larkMessageId: 'om_origin_r3', replyTargetSenderOpenId: botOpenId,
      };
      expect(applyVcMeetingMemberProjection(config.session.dataDir, {
        ...origin, role: 'minutes', status: 'active', responseMode: 'silent',
        capabilities: ['meeting.read'], ownedSinks: [], joinedAtIngestSeq: 0, outputChatId: ds.chatId,
      })).toMatchObject({ ok: true });
      ds.session.vcMeetingImTurnOrigins = { om_origin_r3: origin };
      const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js') as any;
      deliver(ds, { ...finalOutputMsg(), turnId: 'om_origin_r3' }, 'tag', 0);
      await vi.advanceTimersByTimeAsync(2000);

      expect(sessionReply).toHaveBeenCalledOnce();
      expectBodyOnlyMention(String(sessionReply.mock.calls[0][1]), botOpenId);
      expect(onZeroPromptFinal).not.toHaveBeenCalled();
    });

    it('runner owner with unknown evidence uses the body instead of a footer-only card (review R3 #6)', async () => {
      const owner = 'ou_r3_unknown_runner_owner';
      writeFileSync(join(config.session.dataDir, 'bots-info.json'), '[]');
      writeFileSync(join(config.session.dataDir, 'bot-openids-app_test.json'), '{}');
      const sessionReply = vi.fn(async () => 'om_reply');
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs();
      ds.session.cliId = 'mira';
      ds.session.ownerOpenId = owner;
      ds.ownerOpenId = owner;
      ds.session.creatorOpenId = owner;
      // A newer human turn is not evidence about the original owner.
      ds.session.quoteTargetSenderOpenId = 'ou_recent_human';
      ds.session.quoteTargetSenderIsBot = false;
      const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js') as any;
      deliver(ds, finalOutputMsg(), 'tag', 0);
      await vi.advanceTimersByTimeAsync(10);

      expect(sessionReply).toHaveBeenCalledOnce();
      expectBodyOnlyMention(String(sessionReply.mock.calls[0][1]), owner);
    });

    it('runner owner with definitive human evidence keeps the footer (review R3 #6)', async () => {
      const owner = 'ou_r3_human_runner_owner';
      writeFileSync(join(config.session.dataDir, 'bots-info.json'), '[]');
      writeFileSync(join(config.session.dataDir, 'bot-openids-app_test.json'), '{}');
      const sessionReply = vi.fn(async () => 'om_reply');
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs();
      ds.session.cliId = 'mira';
      ds.session.ownerOpenId = owner;
      ds.ownerOpenId = owner;
      ds.session.creatorOpenId = owner;
      ds.session.quoteTargetSenderOpenId = owner;
      ds.session.quoteTargetSenderIsBot = false;
      const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js') as any;
      deliver(ds, finalOutputMsg(), 'tag', 0);
      await vi.advanceTimersByTimeAsync(10);

      expect(sessionReply).toHaveBeenCalledOnce();
      const card = JSON.parse(String(sessionReply.mock.calls[0][1]));
      const footer = card.body.elements.find((element: any) => element.element_id === 'botmux_reply_footer');
      expect(footer?.content).toContain(`<at id=${owner}></at>`);
      expect(card.body.elements[0]?.content ?? '').not.toContain(owner);
    });

    async function bindReportRoot() {
      vi.stubEnv('BOTMUX_CORE_ONLY', '1');
      const { createDispatchReportBinding, loadOrCreateDispatchReportBindingSecret } = await import('../src/core/dispatch-report-binding.js');
      const reportBinding = createDispatchReportBinding(loadOrCreateDispatchReportBindingSecret(config.session.dataDir), {
        dispatchRoot: 'om_root', targetLarkAppId: 'cli_orchestrator', targetSessionId: 'session-orchestrator',
        targetChatId: 'oc_orchestrator', targetScope: 'chat', sourceName: 'review', issuedAt: new Date().toISOString(),
      });
      writeFileSync(join(config.session.dataDir, 'orchestrate-dispatch.json'), JSON.stringify({ om_root: { reportBinding } }));
    }

    it('unknown direct initiator in a verified dispatch topic uses report only (review R3 dispatch #2)', async () => {
      const dispatcher = 'ou_unknown_dispatch_direct';
      writeFileSync(join(config.session.dataDir, 'bots-info.json'), '[]');
      writeFileSync(join(config.session.dataDir, 'bot-openids-app_test.json'), '{}');
      await bindReportRoot();
      const onZeroPromptFinal = vi.fn(async () => {});
      const sessionReply = vi.fn(async () => 'om_reply');
      initWorkerPool({ sessionReply, onZeroPromptFinal, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs();
      ds.adoptedFrom = undefined;
      ds.scope = 'thread';
      ds.session.scope = 'thread';
      ds.session.promptInjection = 'none';
      ds.session.turnReplyContexts = { 'turn-1': { target, replyTargetSenderOpenId: dispatcher } };
      const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js') as any;
      deliver(ds, finalOutputMsg(), 'tag', 0);
      await vi.advanceTimersByTimeAsync(2000);

      expect(sessionReply).toHaveBeenCalledOnce();
      expect(String(sessionReply.mock.calls[0][1])).not.toContain(dispatcher);
      expect(onZeroPromptFinal).toHaveBeenCalledWith(ds, { turnId: 'turn-1', content: 'final answer', dispatchRoot: 'om_root' });
    });

    it('control-only bot requester in a verified dispatch topic uses report only (review R3 dispatch #2)', async () => {
      const dispatcher = 'ou_verified_control_dispatcher';
      await bindReportRoot();
      const onZeroPromptFinal = vi.fn(async () => {});
      const sessionReply = vi.fn(async () => 'om_reply');
      initWorkerPool({ sessionReply, onZeroPromptFinal, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs();
      ds.adoptedFrom = undefined;
      ds.scope = 'thread';
      ds.session.scope = 'thread';
      ds.session.promptInjection = 'none';
      const control = {
        record: { sink: { kind: 'im', context: { target, requesterOpenId: dispatcher, requesterIsBot: true }, chatId: ds.chatId, chatType: ds.chatType } },
        owns: () => true,
        freezeTransport: (_key: string, proposed: unknown) => proposed,
        effect: vi.fn(),
      };
      const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js') as any;
      deliver(ds, finalOutputMsg(), 'tag', 0, undefined, control.owns, target,
        undefined, undefined, undefined, undefined, control);
      await vi.advanceTimersByTimeAsync(2000);

      expect(sessionReply).toHaveBeenCalledOnce();
      expect(String(sessionReply.mock.calls[0][1])).not.toContain(dispatcher);
      expect(onZeroPromptFinal).toHaveBeenCalledWith(ds, { turnId: 'turn-1', content: 'final answer', dispatchRoot: 'om_root' });
    });

    it('runner explicit-human evidence wins over a stale bot registry hit (review R3 owner conflict)', async () => {
      const owner = 'ou_runner_human_stale_hit';
      writeFileSync(join(config.session.dataDir, 'bots-info.json'), JSON.stringify([
        { larkAppId: 'cli_stale', botName: 'StaleOwner', botOpenId: 'ou_stale_self' },
      ]));
      writeFileSync(join(config.session.dataDir, 'bot-openids-app_test.json'), JSON.stringify({ StaleOwner: owner }));
      const sessionReply = vi.fn(async () => 'om_reply');
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs();
      ds.session.cliId = 'mira';
      ds.session.ownerOpenId = owner;
      ds.ownerOpenId = owner;
      ds.session.creatorOpenId = owner;
      ds.session.quoteTargetSenderOpenId = owner;
      ds.session.quoteTargetSenderIsBot = false;
      const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js') as any;
      deliver(ds, finalOutputMsg(), 'tag', 0);
      await vi.advanceTimersByTimeAsync(10);

      expect(sessionReply).toHaveBeenCalledOnce();
      const card = JSON.parse(String(sessionReply.mock.calls[0][1]));
      const footer = card.body.elements.find((element: any) => element.element_id === 'botmux_reply_footer');
      expect(footer?.content).toContain(`<at id=${owner}></at>`);
    });

    it('runner unknown owner is not reintroduced by the footer in a verified dispatch topic (review R3 dispatch #5)', async () => {
      const owner = 'ou_runner_dispatch_unknown';
      writeFileSync(join(config.session.dataDir, 'bots-info.json'), '[]');
      writeFileSync(join(config.session.dataDir, 'bot-openids-app_test.json'), '{}');
      await bindReportRoot();
      const sessionReply = vi.fn(async () => 'om_reply');
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs();
      ds.session.cliId = 'mira';
      ds.session.ownerOpenId = owner;
      ds.ownerOpenId = owner;
      ds.session.creatorOpenId = owner;
      ds.session.quoteTargetSenderOpenId = 'ou_recent_human';
      ds.session.quoteTargetSenderIsBot = false;
      const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js') as any;
      deliver(ds, finalOutputMsg(), 'tag', 0);
      await vi.advanceTimersByTimeAsync(10);

      expect(sessionReply).toHaveBeenCalledOnce();
      expect(String(sessionReply.mock.calls[0][1])).not.toMatch(/<at\b/);
    });

    it('runner dispatch keeps an exact human owner in the footer (review R3 dispatch #5)', async () => {
      const owner = 'ou_runner_dispatch_human';
      writeFileSync(join(config.session.dataDir, 'bots-info.json'), '[]');
      writeFileSync(join(config.session.dataDir, 'bot-openids-app_test.json'), '{}');
      await bindReportRoot();
      const sessionReply = vi.fn(async () => 'om_reply');
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs();
      ds.session.cliId = 'mira';
      ds.session.ownerOpenId = owner;
      ds.ownerOpenId = owner;
      ds.session.creatorOpenId = owner;
      ds.session.quoteTargetSenderOpenId = owner;
      ds.session.quoteTargetSenderIsBot = false;
      const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js') as any;
      deliver(ds, finalOutputMsg(), 'tag', 0);
      await vi.advanceTimersByTimeAsync(10);

      expect(sessionReply).toHaveBeenCalledOnce();
      const card = JSON.parse(String(sessionReply.mock.calls[0][1]));
      const footer = card.body.elements.find((element: any) => element.element_id === 'botmux_reply_footer');
      expect(footer?.content).toContain(`<at id=${owner}></at>`);
    });
  });

  it.each(['claude-code', 'codex', 'hermes'] as const)(
    'zero-prompt %s terminal finals inherit the initiator at start and use fresh normal cards through retries', async cliId => {
      const sessionReply = vi.fn().mockRejectedValueOnce(new Error('network error')).mockResolvedValue('om_reply');
      const onZeroPromptFinal = vi.fn(async () => {});
      initWorkerPool({ sessionReply, onZeroPromptFinal, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs();
      ds.adoptedFrom = undefined;
      ds.scope = 'chat';
      ds.session.cliId = cliId;
      ds.session.promptInjection = 'none';
      ds.session.quoteTargetId = 'om_original';
      ds.session.quoteTargetSenderOpenId = 'ou_initiator';
      ds.session.quoteTargetSenderIsBot = true;
      ds.session.turnReplyContexts = { om_original: {
        target: { mode: 'thread', rootMessageId: 'om_original_topic' },
        replyTargetSenderOpenId: 'ou_initiator', replyTargetSenderIsBot: true,
      } };
      __testOnly_setupWorkerHandlers(ds, ds.worker as any);
      ds.worker!.emit('message', { type: 'terminal_turn_started', turnId: 'local-native-1', startedAtMs: Date.now() });
      ds.session.quoteTargetId = 'om_new';
      ds.session.quoteTargetSenderOpenId = 'ou_later';
      ds.session.turnReplyContexts.om_new = {
        target: { mode: 'quote', rootMessageId: 'om_new_topic' },
        replyTargetSenderOpenId: 'ou_later', replyTargetSenderIsBot: true,
      };
      ds.worker!.emit('message', {
        ...finalOutputMsg(), sessionId: ds.session.sessionId, turnId: 'local-native-1',
        terminalLocal: true, content: 'Recovered review final',
      });
      await vi.advanceTimersByTimeAsync(10);
      // The in-flight attempt owns its frozen address even if bounded records
      // are pruned before the retry.
      delete ds.session.turnReplyContexts['local-native-1'];
      await vi.advanceTimersByTimeAsync(30_000);
      expect(sessionReply).toHaveBeenCalledTimes(2);
      for (const call of sessionReply.mock.calls) {
        const card = String(call[1]);
        expect(card).toContain('Recovered review final');
        expect(card).toContain('<at id=ou_initiator></at>');
        expect(card).not.toContain('ou_later');
        expect(card).not.toMatch(/终端本地对话|来自终端/);
        expect(call[5]).toMatchObject({ replyTarget: { mode: 'thread', rootMessageId: 'om_original_topic' } });
      }
      expect(sessionReply.mock.calls[0][5].uuid).toBe(sessionReply.mock.calls[1][5].uuid);
      expect(updateMessageMock).not.toHaveBeenCalled();
      expect(onZeroPromptFinal).not.toHaveBeenCalled();
      ds.worker!.emit('message', { type: 'terminal_turn_started', turnId: 'local-native-2', startedAtMs: Date.now() });
      ds.worker!.emit('message', {
        ...finalOutputMsg(), sessionId: ds.session.sessionId, turnId: 'local-native-2',
        lastUuid: 'uuid-2', terminalLocal: true, content: 'Next terminal final',
      });
      await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledTimes(3));
      expect(String(sessionReply.mock.calls[2][1])).toContain('<at id=ou_later></at>');
      expect(sessionReply.mock.calls[2][5]).toMatchObject({ replyTarget: { mode: 'quote', rootMessageId: 'om_new_topic' } });
    },
  );

  it('emits user-typed local turn starts for permission binding without widening other prompt modes', () => {
    const send = vi.fn();
    const sendStart = productionFunction('src/worker.ts', 'sendTerminalTurnStarted', {
      zeroPromptTerminalSync: () => false,
      sentTerminalTurnStarts: new WeakSet(),
      send,
    });

    sendStart({ turnId: 'local-user', isLocal: true });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'terminal_turn_started', turnId: 'local-user' }));
    sendStart({ turnId: 'om_managed', isLocal: false });
    sendStart({ turnId: 'local-headless-wake', isLocal: true, isBackgroundWake: true });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('the bridge queue callback emits user-typed local turn starts in default prompt mode', () => {
    // R3 wiring regression: notifyTerminalTurnStarted is the callback handed to
    // BridgeTurnQueue/CodexBridgeQueue. Its zero-prompt early return must not
    // swallow the start frame of a genuine user-typed local turn in default
    // prompt-injection mode — the daemon tracks activeTerminalLocalTurn only
    // from this frame, and permission claims must match that exact turn.
    const send = vi.fn();
    const scope: Record<string, unknown> = {
      zeroPromptTerminalSync: () => false,
      sentTerminalTurnStarts: new WeakSet<object>(),
      send,
      log: () => {},
      isSuppressedNonTerminalMonitorWake: () => false,
      backgroundAuthorityHold: { isBackgroundHeld: () => false },
    };
    scope.sendTerminalTurnStarted = productionFunction('src/worker.ts', 'sendTerminalTurnStarted', scope);
    const notify = productionFunction('src/worker.ts', 'notifyTerminalTurnStarted', scope);

    notify({ turnId: 'local-user', isLocal: true, userUuid: 'u1' });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'terminal_turn_started', turnId: 'local-user' }));

    // Headless Monitor micro-turns and scheduled/background wakes keep the
    // previous suppression in default mode.
    send.mockClear();
    notify({ turnId: 'local-headless-mon1', isLocal: true, wakeNonTerminalMonitor: true });
    notify({ turnId: 'scheduled-fire-1', isLocal: true, isScheduled: true });
    expect(send).not.toHaveBeenCalled();
  });

  it('tracks the exact terminal-local execution in default prompt mode and clears only its own terminal', async () => {
    initWorkerPool({ sessionReply: vi.fn(async () => 'om_reply'), getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.session.promptInjection = 'default';
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    const terminal = (turnId: string) => ({
      type: 'turn_terminal', sessionId: ds.session.sessionId, turnId, status: 'completed',
    });

    ds.worker!.emit('message', { type: 'terminal_turn_started', turnId: 'local-a', startedAtMs: Date.now() });
    expect(ds.activeTerminalLocalTurn).toEqual({ turnId: 'local-a', workerGeneration: ds.workerGeneration });
    ds.worker!.emit('message', { type: 'terminal_turn_started', turnId: 'local-b', startedAtMs: Date.now() });
    expect(ds.activeTerminalLocalTurn).toEqual({ turnId: 'local-b', workerGeneration: ds.workerGeneration });
    ds.worker!.emit('message', terminal('local-a'));
    expect(ds.activeTerminalLocalTurn?.turnId).toBe('local-b');
    ds.worker!.emit('message', terminal('local-b'));
    expect(ds.activeTerminalLocalTurn).toBeUndefined();
  });

  it('does not enable terminal final forwarding in ordinary or adopted sessions', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    for (const zero of [false, true]) {
      const ds = makeDs();
      if (zero) ds.session.promptInjection = 'none';
      else ds.adoptedFrom = undefined;
      __testOnly_setupWorkerHandlers(ds, ds.worker as any);
      ds.worker!.emit('message', { type: 'terminal_turn_started', turnId: 'local-native', startedAtMs: Date.now() });
      ds.worker!.emit('message', { ...finalOutputMsg(), turnId: 'local-native', terminalLocal: true });
      expect(ds.session.turnReplyContexts?.['local-native']).toBeUndefined();
    }
    await vi.advanceTimersByTimeAsync(10);
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it.each(['claude-code', 'codex', 'hermes'] as const)(
    'zero-injection %s finals @ the exact initiating bot once without an extra HTTP report', async cliId => {
      const sessionReply = vi.fn(async () => 'om_reply');
      const onZeroPromptFinal = vi.fn(async () => {});
      initWorkerPool({ sessionReply, onZeroPromptFinal, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs();
      ds.session.cliId = cliId;
      ds.session.promptInjection = 'none';
      ds.session.ownerOpenId = 'ou_owner';
      ds.session.quoteTargetId = 'turn-new';
      ds.session.quoteTargetSenderOpenId = 'ou_new_sender';
      ds.session.replyTargets = {
        'turn-1': { updatedAt: new Date().toISOString(), senderOpenId: 'ou_initiating_bot',
          participants: [{ openId: 'ou_initiating_bot', isBot: true }, { openId: 'ou_other', isBot: false }] },
      };
      const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
      deliver(ds, finalOutputMsg(), 'tag', 0);
      await vi.advanceTimersByTimeAsync(10);
      const card = String(sessionReply.mock.calls[0][1]);
      expect(card.match(/<at id=ou_initiating_bot><\/at>/g)).toHaveLength(1);
      expectBodyOnlyMention(card, 'ou_initiating_bot');
      for (const id of ['ou_owner', 'ou_new_sender', 'ou_other']) expect(card).not.toContain(`<at id=${id}>`);
      expect(onZeroPromptFinal).not.toHaveBeenCalled();
    },
  );

  it('zero-injection final retries retain the original human sender even after the turn records are pruned', async () => {
    const sessionReply = vi.fn().mockRejectedValueOnce(new Error('network error')).mockResolvedValue('om_reply');
    const onZeroPromptFinal = vi.fn(async () => {});
    initWorkerPool({ sessionReply, onZeroPromptFinal, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    ds.initConfig = { promptInjection: 'none' } as any;
    ds.session.ownerOpenId = 'ou_owner';
    ds.session.turnReplyContexts = { 'turn-1': {
      target: { mode: 'thread', rootMessageId: 'om_original' },
      replyTargetSenderOpenId: 'ou_initiator', replyTargetSenderIsBot: false,
    } };
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
    deliver(ds, finalOutputMsg(), 'tag', 0);
    await vi.advanceTimersByTimeAsync(10);
    ds.session.turnReplyContexts = {};
    ds.session.quoteTargetId = 'turn-new';
    ds.session.quoteTargetSenderOpenId = 'ou_other';
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sessionReply).toHaveBeenCalledTimes(2);
    for (const call of sessionReply.mock.calls) {
      expect(String(call[1])).toContain('<at id=ou_initiator></at>');
      expect(String(call[1])).not.toContain('<at id=ou_owner>');
      expect(String(call[1])).not.toContain('<at id=ou_other>');
    }
    expect(onZeroPromptFinal).toHaveBeenCalledTimes(1);
  });

  it.each(['ou_stale', 'all', 'cli_peer', 'ou_bot'])(
    'zero-injection final never guesses or emits an invalid/self recipient (%s)', async sender => {
      const sessionReply = vi.fn(async () => 'om_reply');
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs();
      ds.session.promptInjection = 'none';
      ds.session.ownerOpenId = 'ou_owner';
      ds.session.quoteTargetId = sender === 'ou_stale' ? 'turn-new' : 'turn-1';
      ds.session.quoteTargetSenderOpenId = sender;
      const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
      deliver(ds, finalOutputMsg(), 'tag', 0);
      await vi.advanceTimersByTimeAsync(10);
      expect(String(sessionReply.mock.calls[0][1])).not.toContain('<at id=');
    },
  );

  it('zero-injection accepts a legacy sender only for the matching reply turn', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    ds.session.promptInjection = 'none';
    ds.session.quoteTargetId = 'original-turn';
    ds.session.quoteTargetSenderOpenId = 'ou_original_bot';
    ds.session.quoteTargetSenderIsBot = true;
    const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
    deliver(ds, { ...finalOutputMsg(), replyTurnId: 'original-turn' }, 'tag', 0);
    await vi.advanceTimersByTimeAsync(10);
    expect(String(sessionReply.mock.calls[0][1])).toContain('<at id=ou_original_bot></at>');
  });

  describe('zero-injection reply that names a peer bot in prose', () => {
    // A zero-injection CLI cannot pass --mention; the daemon renders its final
    // reply. A Pi bot wrote "@Dev(Claude) 请执行合并" for a turn a human started,
    // and the card @-ed that human while the named bot never woke up.
    function seedPeerBots(): void {
      writeFileSync(join(config.session.dataDir, 'bots-info.json'), JSON.stringify([
        { larkAppId: 'app_test', botName: 'Reviewer(pi)', cliId: 'pi', botOpenId: 'ou_bot' },
        { larkAppId: 'cli_claude', botName: 'Dev(Claude)', cliId: 'claude-code', botOpenId: 'ou_claude_selfview' },
        { larkAppId: 'cli_codex', botName: 'Dev(codex)', cliId: 'codex', botOpenId: 'ou_codex_selfview' },
        { larkAppId: 'cli_unseen', botName: 'Other(pi)', cliId: 'pi', botOpenId: 'ou_unseen_selfview' },
      ]));
      // Open_ids as THIS app sees the peers; the self-view ids above are the wrong scope.
      writeFileSync(join(config.session.dataDir, 'bot-openids-app_test.json'), JSON.stringify({
        'Dev(Claude)': 'ou_claude_here',
        'Dev(codex)': 'ou_codex_here',
      }));
    }

    function zeroPromptDs(initiator: { openId: string; isBot?: boolean }): DaemonSession {
      const ds = makeDs();
      ds.session.cliId = 'pi';
      ds.session.promptInjection = 'none';
      ds.session.turnReplyContexts = { 'turn-1': {
        target: { mode: 'thread', rootMessageId: 'om_root' },
        replyTargetSenderOpenId: initiator.openId, replyTargetSenderIsBot: initiator.isBot,
      } };
      return ds;
    }

    async function deliver(ds: DaemonSession, content: string, extra: Partial<Extract<WorkerToDaemon, { type: 'final_output' }>> = {}) {
      const sessionReply = vi.fn(async () => 'om_reply');
      const onZeroPromptFinal = vi.fn(async () => {});
      initWorkerPool({ sessionReply, onZeroPromptFinal, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
      __testOnly_deliverFinalOutput(ds, { ...finalOutputMsg(), content, ...extra }, 'tag', 0);
      await vi.advanceTimersByTimeAsync(10);
      expect(sessionReply).toHaveBeenCalledTimes(1);
      return { card: String(sessionReply.mock.calls[0][1]), onZeroPromptFinal };
    }

    const ats = (card: string) => [...card.matchAll(/<at id=([^>]+)><\/at>/g)].map(m => m[1]);

    it.each([
      { openId: 'ou_peer_bot', isBot: true },
      { openId: 'ou_human', isBot: false },
      { openId: 'ou_unknown', isBot: undefined },
    ])('only reminds a human on an empty completion notice (isBot=$isBot)', async initiator => {
      const { card, onZeroPromptFinal } = await deliver(zeroPromptDs(initiator), '⚠️ Empty output', {
        emptyCompletedNotice: true,
      });

      expect(ats(card)).toEqual(initiator.isBot === false ? [initiator.openId] : []);
      expect(onZeroPromptFinal).not.toHaveBeenCalled();
    });

    it('drops the footer mention for an unclassified outputControl requester on an empty notice', async () => {
      // An outputControl/handoff actor whose bot-ness cannot be proven must not
      // reach the footer as a raw open_id: a bot behind that id would be woken
      // by the diagnostic. The turnReplyContext path already blanks unknown
      // evidence, so this pins the control-sourced recipient branch.
      const unknownOpenId = 'ou_unknown_control_actor';
      const onZeroPromptFinal = vi.fn(async () => {});
      const sessionReply = vi.fn(async () => 'om_reply');
      initWorkerPool({ sessionReply, onZeroPromptFinal, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs();
      ds.session.cliId = 'pi';
      ds.session.promptInjection = 'none';
      const controlTarget = { mode: 'thread' as const, rootMessageId: 'om_root' };
      const control: any = {
        record: { sink: { kind: 'im', context: { target: controlTarget, requesterOpenId: unknownOpenId }, chatId: ds.chatId, chatType: ds.chatType } },
        owns: () => true,
        freezeTransport: (_key: string, proposed: unknown) => proposed,
        effect: vi.fn(),
      };
      const { __testOnly_deliverFinalOutput: deliverControl } = await import('../src/core/worker-pool.js') as any;
      deliverControl(ds, { ...finalOutputMsg(), emptyCompletedNotice: true }, 'tag', 0,
        undefined, control.owns, controlTarget, undefined, undefined, undefined, undefined, control);
      await vi.advanceTimersByTimeAsync(10);

      expect(sessionReply).toHaveBeenCalledTimes(1);
      expect(ats(String(sessionReply.mock.calls[0][1]))).toEqual([]);
      expect(onZeroPromptFinal).not.toHaveBeenCalled();
    });

    it.each([false, true])(
      'keeps the initiating peer bot @ on an ordinary om_* reply (managed origin retained=%s)',
      async retained => {
        const turnId = 'om_peer_review_turn';
        const ds = zeroPromptDs({ openId: 'ou_peer_bot', isBot: true });
        ds.session.turnReplyContexts = { [turnId]: ds.session.turnReplyContexts!['turn-1'] };
        if (retained) {
          ds.managedTurnOrigin = { turnId, capability: 'ordinary-turn-capability', preexistingProcessIdentities: [] };
        }

        const { card, onZeroPromptFinal } = await deliver(ds, '复审完成，请继续。', { turnId });

        expect(ats(card)).toEqual(['ou_peer_bot']);
        expect(card).toContain('<at id=ou_peer_bot></at> 复审完成，请继续。');
        expect(onZeroPromptFinal).not.toHaveBeenCalled();
      },
    );

    it('keeps the ordinary peer bot @ across a retry after the live origin is revoked', async () => {
      const turnId = 'om_peer_retry_turn';
      const sessionReply = vi.fn()
        .mockRejectedValueOnce(new Error('transient'))
        .mockResolvedValueOnce('om_reply');
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = zeroPromptDs({ openId: 'ou_peer_bot', isBot: true });
      ds.session.turnReplyContexts = { [turnId]: ds.session.turnReplyContexts!['turn-1'] };
      ds.managedTurnOrigin = { turnId, capability: 'ordinary-turn-capability', preexistingProcessIdentities: [] };
      const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;

      __testOnly_deliverFinalOutput(ds, { ...finalOutputMsg(), turnId, content: '复审完成，请继续。' }, 'tag', 0);
      await vi.advanceTimersByTimeAsync(0);
      ds.managedTurnOrigin = undefined;
      await vi.advanceTimersByTimeAsync(5000);

      expect(sessionReply).toHaveBeenCalledTimes(2);
      for (const call of sessionReply.mock.calls) {
        expect(ats(String(call[1]))).toEqual(['ou_peer_bot']);
      }
    });

    it.each([
      'schedule:a1b2c3d4:00000000-0000-4000-8000-000000000000',
      'scheduled-fire-1',
    ])('does not turn a genuine scheduled final into an ordinary zero-prompt reply: %s', async turnId => {
      const replyTurnId = 'om_scheduled_anchor';
      const ds = zeroPromptDs({ openId: 'ou_peer_bot', isBot: true });
      ds.session.turnReplyContexts = { [replyTurnId]: ds.session.turnReplyContexts!['turn-1'] };
      ds.managedTurnOrigin = { turnId, capability: 'scheduled-turn-capability', preexistingProcessIdentities: [] };
      const { card } = await deliver(ds, '定时任务已完成。', { turnId, replyTurnId });
      expect(ats(card)).toEqual([]);
    });

    it('@s the named bot where it is written instead of the human who started the turn', async () => {
      seedPeerBots();
      const content = '复审结论：可合。\n\n@Dev(Claude) 请按合码人口径执行合并。';
      const { card, onZeroPromptFinal } = await deliver(zeroPromptDs({ openId: 'ou_human', isBot: false }), content);
      expect(card).toContain('<at id=ou_claude_here></at> 请按合码人口径执行合并');
      expect(ats(card)).toEqual(['ou_claude_here']);
      // The automatic dispatch report still carries the model's own text.
      expect(onZeroPromptFinal).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ content }));
    });

    it('still resolves the named bot when bots-info.json carries malformed rows', async () => {
      seedPeerBots();
      const path = join(config.session.dataDir, 'bots-info.json');
      writeFileSync(path, JSON.stringify([
        null,
        { larkAppId: 'cli_bad', botName: 42 },
        { larkAppId: 'cli_bad_cli', botName: 'Bad(cli)', cliId: 42 },
        ...JSON.parse(readFileSync(path, 'utf8')),
      ]));
      const { card } = await deliver(zeroPromptDs({ openId: 'ou_human', isBot: false }), '@Dev(Claude) 请执行合并');
      expect(ats(card)).toEqual(['ou_claude_here']);
    });

    it('keeps a bot initiator known only from the cross-ref when bots-info.json carries a null row', async () => {
      seedPeerBots();
      const path = join(config.session.dataDir, 'bots-info.json');
      writeFileSync(path, JSON.stringify([null, ...JSON.parse(readFileSync(path, 'utf8'))]));
      const ds = zeroPromptDs({ openId: 'ou_claude_here', isBot: true });
      // No recorded bot flag: whether the initiator is a bot comes from the cross-ref alone.
      delete ds.session.turnReplyContexts!['turn-1'].replyTargetSenderIsBot;
      const { card } = await deliver(ds, '@Dev(codex) 你那条也核实了');
      expect(ats(card).sort()).toEqual(['ou_claude_here', 'ou_codex_here']);
    });

    it('@s nobody rather than the human when the named bot cannot be resolved', async () => {
      seedPeerBots();
      const { card } = await deliver(zeroPromptDs({ openId: 'ou_human', isBot: false }), '@Other(pi) 请执行合并');
      expect(card).toContain('@Other(pi) 请执行合并');
      expect(ats(card)).toEqual([]);
    });

    it('keeps the @ of a bot initiator alongside the bot the reply names', async () => {
      seedPeerBots();
      const { card, onZeroPromptFinal } = await deliver(
        zeroPromptDs({ openId: 'ou_claude_here', isBot: true }), '复审通过。@Dev(codex) 你那条也核实了');
      expect(card).toContain('<at id=ou_codex_here></at> 你那条也核实了');
      expect(ats(card).sort()).toEqual(['ou_claude_here', 'ou_codex_here']);
      // The initiating bot still receives the result through its @, not a second HTTP report.
      expect(onZeroPromptFinal).not.toHaveBeenCalled();
    });

    it('@s a bot initiator named in the reply only once', async () => {
      seedPeerBots();
      const { card } = await deliver(zeroPromptDs({ openId: 'ou_claude_here', isBot: true }), '@Dev(Claude) 复审通过');
      expect(ats(card)).toEqual(['ou_claude_here']);
      expect(card).toContain('<at id=ou_claude_here></at> 复审通过');
    });

    it('leaves replies that name no peer bot exactly as before', async () => {
      seedPeerBots();
      const content = '示例 `@Dev(Claude)`，我是 @Reviewer(pi)，邮件 a@Dev(Claude)';
      const { card } = await deliver(zeroPromptDs({ openId: 'ou_human', isBot: false }), content);
      expect(ats(card)).toEqual(['ou_human']);
    });

    it('keeps the requester-only feedback control when the reply is addressed to a bot', async () => {
      seedPeerBots();
      const ds = zeroPromptDs({ openId: 'ou_human', isBot: false });
      ds.feedbackPolicy = normalizeFeedbackPolicy({ enabled: true });
      const { card } = await deliver(ds, '@Dev(Claude) 请执行合并');
      expect(ats(card)).toEqual(['ou_claude_here']);
      expect(card).toContain('botmux_feedback');
    });

    it('does not change failed turns, private chats or ordinary sessions', async () => {
      seedPeerBots();
      const failed = await deliver(zeroPromptDs({ openId: 'ou_human', isBot: false }),
        '⚠️ 执行失败 @Dev(Claude)', { turnFailed: true });
      expect(ats(failed.card)).toEqual(['ou_human']);

      const p2p = zeroPromptDs({ openId: 'ou_human', isBot: false });
      p2p.chatType = 'p2p';
      expect(ats((await deliver(p2p, '@Dev(Claude) 请执行合并')).card)).toEqual(['ou_human']);

      const ordinary = makeDs();
      ordinary.session.ownerOpenId = 'ou_owner';
      expect(ats((await deliver(ordinary, '@Dev(Claude) 请执行合并')).card)).toEqual(['ou_owner']);
    });
  });

  it('addresses Mira daemon fallback output back to the bot dispatcher', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });

    const ds = makeDs();
    ds.session.cliId = 'mira';
    ds.session.ownerOpenId = undefined;
    ds.ownerOpenId = undefined;
    ds.session.creatorOpenId = 'ou_dispatcher_bot';
    ds.session.quoteTargetSenderIsBot = true;

    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);

    await vi.advanceTimersByTimeAsync(10);

    expect(sessionReply).toHaveBeenCalledTimes(1);
    const cardJson = sessionReply.mock.calls[0][1] as string;
    expect(cardJson).toContain('<at id=ou_dispatcher_bot></at>');
    expectBodyOnlyMention(cardJson, 'ou_dispatcher_bot');
  });

  it.each(['mira', 'mir', 'dsh'] as const)('addresses %s daemon fallback output back to the bot dispatcher', async (cliId) => {
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });

    const ds = makeDs();
    ds.session.cliId = cliId;
    ds.session.ownerOpenId = undefined;
    ds.ownerOpenId = undefined;
    ds.session.creatorOpenId = 'ou_dispatcher_bot';
    ds.session.quoteTargetSenderIsBot = true;

    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);

    await vi.advanceTimersByTimeAsync(10);

    expect(sessionReply).toHaveBeenCalledTimes(1);
    const cardJson = sessionReply.mock.calls[0][1] as string;
    expect(cardJson).toContain('<at id=ou_dispatcher_bot></at>');
    expectBodyOnlyMention(cardJson, 'ou_dispatcher_bot');
  });

  it('addresses Mira fallback output to a known-bot owner (/repo-primed dispatch)', async () => {
    // `botmux dispatch --repo` primes the thread with "@bot /repo <path>",
    // which records the dispatching bot as ownerOpenId (daemon /repo
    // session-create path) instead of nulling it like @-mention auto-create.
    writeFileSync(
      join(config.session.dataDir, 'bot-openids-app_test.json'),
      JSON.stringify({ Orchestrator: 'ou_orch_bot' }),
    );

    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });

    const ds = makeDs();
    ds.session.cliId = 'mira';
    ds.session.ownerOpenId = 'ou_orch_bot';
    ds.ownerOpenId = 'ou_orch_bot';
    ds.session.creatorOpenId = 'ou_orch_bot';
    ds.session.quoteTargetSenderIsBot = true;

    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);

    await vi.advanceTimersByTimeAsync(10);

    expect(sessionReply).toHaveBeenCalledTimes(1);
    const cardJson = sessionReply.mock.calls[0][1] as string;
    expect(cardJson).toContain('<at id=ou_orch_bot></at>');
    expectBodyOnlyMention(cardJson, 'ou_orch_bot');
  });

  describe('in a topic opened by botmux dispatch', () => {
    // The dispatcher already gets the result through `botmux report
    // --dispatch-root`; an @ in the sub-topic only starts a fresh dispatcher
    // session there without the dispatch context (#1887).
    async function bindTopicToDispatcher(tamper = false): Promise<void> {
      vi.stubEnv('BOTMUX_CORE_ONLY', '1');
      const { createDispatchReportBinding, loadOrCreateDispatchReportBindingSecret } = await import('../src/core/dispatch-report-binding.js');
      const reportBinding = createDispatchReportBinding(loadOrCreateDispatchReportBindingSecret(config.session.dataDir), {
        dispatchRoot: 'om_root', targetLarkAppId: 'cli_orchestrator', targetSessionId: 'session-orchestrator',
        targetChatId: 'oc_chat', targetScope: 'chat', sourceName: 'review', issuedAt: '2026-10-18T00:00:00.000Z',
      });
      if (tamper) reportBinding.signature = 'forged';
      writeFileSync(join(config.session.dataDir, 'orchestrate-dispatch.json'), JSON.stringify({ om_root: { reportBinding } }));
    }

    afterEach(() => { vi.unstubAllEnvs(); });

    async function deliverDispatchedFinal(ds: DaemonSession): Promise<string> {
      const sessionReply = vi.fn(async () => 'om_reply');
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
      __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);
      await vi.advanceTimersByTimeAsync(10);
      expect(sessionReply).toHaveBeenCalledTimes(1);
      return String(sessionReply.mock.calls[0][1]);
    }

    function dispatchedRunnerDs(cliId: string): DaemonSession {
      const ds = makeDs();
      ds.session.cliId = cliId;
      ds.session.ownerOpenId = undefined;
      ds.ownerOpenId = undefined;
      ds.session.creatorOpenId = 'ou_dispatcher_bot';
      ds.session.quoteTargetSenderIsBot = true;
      return ds;
    }

    it.each(['mira', 'mir', 'dsh'] as const)('does not address %s fallback output to the dispatcher', async (cliId) => {
      await bindTopicToDispatcher();
      const card = await deliverDispatchedFinal(dispatchedRunnerDs(cliId));
      expect(card).toContain('final answer');
      expect(card).not.toContain('ou_dispatcher_bot');
    });

    it('does not address a known-bot owner either (/repo-primed dispatch)', async () => {
      await bindTopicToDispatcher();
      writeFileSync(join(config.session.dataDir, 'bot-openids-app_test.json'), JSON.stringify({ Orchestrator: 'ou_orch_bot' }));
      const ds = dispatchedRunnerDs('mira');
      ds.session.ownerOpenId = 'ou_orch_bot';
      ds.ownerOpenId = 'ou_orch_bot';
      expect(await deliverDispatchedFinal(ds)).not.toContain('ou_orch_bot');
    });

    it('still @mentions the bot admin when the dispatched turn failed', async () => {
      await bindTopicToDispatcher();
      vi.mocked(getOwnerOpenId).mockReturnValue('ou_admin_human');
      const sessionReply = vi.fn(async () => 'om_failed_notice');
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
      __testOnly_deliverFinalOutput(dispatchedRunnerDs('dsh'), { ...finalOutputMsg(), content: '⚠️ 模型网关故障', turnFailed: true }, 'tag', 0);
      await vi.advanceTimersByTimeAsync(10);
      const card = String(sessionReply.mock.calls[0][1]);
      expect(card).toContain('<at id=ou_admin_human></at>');
      expect(card).not.toContain('ou_dispatcher_bot');
    });

    it('addresses the ambiguous-terminal failure card to the bot admin, not the dispatcher', async () => {
      await bindTopicToDispatcher();
      vi.mocked(getOwnerOpenId).mockReturnValue('ou_admin_human');
      const sessionReply = vi.fn(async () => 'om_failed_card');
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = dispatchedRunnerDs('dsh');
      ds.adoptedFrom = undefined;
      const { __testOnly_setupWorkerHandlers } = await import('../src/core/worker-pool.js') as any;
      __testOnly_setupWorkerHandlers(ds, ds.worker as any);
      ds.worker!.emit('message', { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'turn-1', status: 'ambiguous' });
      await vi.advanceTimersByTimeAsync(10);
      expect(sessionReply).toHaveBeenCalledOnce();
      expect(JSON.parse(String(sessionReply.mock.calls[0][1]))).toEqual({ turnFailed: true, mentionOpenId: 'ou_admin_human' });
    });

    it('lets a zero-prompt CLI report to the dispatcher instead of @-ing it', async () => {
      await bindTopicToDispatcher();
      const sessionReply = vi.fn(async () => 'om_reply');
      const onZeroPromptFinal = vi.fn(async () => {});
      initWorkerPool({ sessionReply, onZeroPromptFinal, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs();
      ds.adoptedFrom = undefined;
      ds.session.cliId = 'antigravity';
      ds.session.promptInjection = 'none';
      ds.session.quoteTargetId = 'turn-1';
      ds.session.quoteTargetSenderOpenId = 'ou_dispatcher_bot';
      ds.session.quoteTargetSenderIsBot = true;
      const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
      __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);
      await vi.advanceTimersByTimeAsync(2000);
      expect(String(sessionReply.mock.calls[0][1])).not.toContain('ou_dispatcher_bot');
      expect(onZeroPromptFinal).toHaveBeenCalledWith(ds, { turnId: 'turn-1', content: 'final answer', dispatchRoot: 'om_root' });
    });

    it('keeps a V2 frozen dispatcher on the report path without adding an IM mention', async () => {
      await bindTopicToDispatcher();
      const sessionReply = vi.fn(async () => 'om_reply'); const onZeroPromptFinal = vi.fn(async () => {});
      initWorkerPool({ sessionReply, onZeroPromptFinal, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs(); ds.adoptedFrom = undefined; ds.session.cliId = 'antigravity'; ds.session.promptInjection = 'none';
      ds.session.quoteTargetId = 'turn-1'; ds.session.quoteTargetSenderOpenId = 'ou_dispatcher_bot'; ds.session.quoteTargetSenderIsBot = true;
      const message = finalOutputMsg();
      const control: any = { record: { sink: { kind: 'im', context: { target: { mode: 'thread', rootMessageId: 'om_root' }, requesterOpenId: 'ou_dispatcher_bot', requesterIsBot: true } } }, owns: () => true, freezeTransport: (_key: string, proposed: unknown) => proposed };
      const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js') as any;
      deliver(ds, message, 'probe', 0, undefined, control.owns, undefined, undefined, { openId: 'ou_dispatcher_bot', isBot: true }, undefined, undefined, control);
      await vi.advanceTimersByTimeAsync(2000);
      expect(sessionReply).toHaveBeenCalledOnce(); expect(String(sessionReply.mock.calls[0][1])).not.toContain('ou_dispatcher_bot');
      expect(onZeroPromptFinal).toHaveBeenCalledWith(ds, { turnId: 'turn-1', content: 'final answer', dispatchRoot: 'om_root' });
    });

    it('does not @ the dispatcher even when the zero-prompt reply names it', async () => {
      await bindTopicToDispatcher();
      writeFileSync(join(config.session.dataDir, 'bots-info.json'), JSON.stringify([
        { larkAppId: 'cli_orchestrator', botName: 'Orchestrator', cliId: 'claude-code', botOpenId: 'ou_orch_selfview' },
      ]));
      writeFileSync(join(config.session.dataDir, 'bot-openids-app_test.json'), JSON.stringify({ Orchestrator: 'ou_dispatcher_bot' }));
      const sessionReply = vi.fn(async () => 'om_reply');
      const onZeroPromptFinal = vi.fn(async () => {});
      initWorkerPool({ sessionReply, onZeroPromptFinal, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs();
      ds.adoptedFrom = undefined;
      ds.session.cliId = 'antigravity';
      ds.session.promptInjection = 'none';
      ds.session.quoteTargetId = 'turn-1';
      ds.session.quoteTargetSenderOpenId = 'ou_dispatcher_bot';
      ds.session.quoteTargetSenderIsBot = true;
      const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
      __testOnly_deliverFinalOutput(ds, { ...finalOutputMsg(), content: '@Orchestrator 做完了' }, 'tag', 0);
      await vi.advanceTimersByTimeAsync(2000);
      expect(String(sessionReply.mock.calls[0][1])).not.toContain('ou_dispatcher_bot');
      expect(onZeroPromptFinal).toHaveBeenCalledWith(ds, { turnId: 'turn-1', content: '@Orchestrator 做完了', dispatchRoot: 'om_root' });
    });

    it('falls back to the bot admin for a failed zero-prompt turn in a dispatched topic', async () => {
      await bindTopicToDispatcher();
      vi.mocked(getOwnerOpenId).mockReturnValue('ou_admin_human');
      const sessionReply = vi.fn(async () => 'om_failed_notice');
      initWorkerPool({ sessionReply, onZeroPromptFinal: vi.fn(async () => {}), getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs();
      ds.adoptedFrom = undefined;
      ds.session.cliId = 'antigravity';
      ds.session.promptInjection = 'none';
      ds.session.quoteTargetId = 'turn-1';
      ds.session.quoteTargetSenderOpenId = 'ou_dispatcher_bot';
      ds.session.quoteTargetSenderIsBot = true;
      const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
      __testOnly_deliverFinalOutput(ds, { ...finalOutputMsg(), content: '⚠️ 模型网关故障', turnFailed: true }, 'tag', 0);
      await vi.advanceTimersByTimeAsync(10);
      const card = String(sessionReply.mock.calls[0][1]);
      expect(card).toContain('<at id=ou_admin_human></at>');
      expect(card).not.toContain('ou_dispatcher_bot');
    });

    it('keeps the zero-prompt @ and skips the report when the topic binding does not verify', async () => {
      await bindTopicToDispatcher(true);
      const sessionReply = vi.fn(async () => 'om_reply');
      const onZeroPromptFinal = vi.fn(async () => {});
      initWorkerPool({ sessionReply, onZeroPromptFinal, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
      const ds = makeDs();
      ds.adoptedFrom = undefined;
      ds.session.cliId = 'antigravity';
      ds.session.promptInjection = 'none';
      ds.session.quoteTargetId = 'turn-1';
      ds.session.quoteTargetSenderOpenId = 'ou_dispatcher_bot';
      ds.session.quoteTargetSenderIsBot = true;
      const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
      __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);
      await vi.advanceTimersByTimeAsync(2000);
      expect(String(sessionReply.mock.calls[0][1])).toContain('<at id=ou_dispatcher_bot></at>');
      expect(onZeroPromptFinal).not.toHaveBeenCalled();
    });

    it('keeps addressing the dispatcher when the topic binding does not verify', async () => {
      await bindTopicToDispatcher(true);
      expect(await deliverDispatchedFinal(dispatchedRunnerDs('dsh'))).toContain('<at id=ou_dispatcher_bot></at>');
    });
  });

  it('keeps daemon final-output footer addressing for a human owner', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });

    const ds = makeDs();
    ds.session.ownerOpenId = 'ou_human';
    ds.ownerOpenId = 'ou_human';

    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);

    await vi.advanceTimersByTimeAsync(10);

    expect(sessionReply).toHaveBeenCalledTimes(1);
    const cardJson = sessionReply.mock.calls[0][1] as string;
    expect(cardJson).toContain('<at id=ou_human></at>');
  });

  it('removes local file destinations from sandboxed bridge fallback output', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });

    const ds = makeDs();
    ds.session.sandbox = true;
    const home = homedir().replace(/\/+$/, '');
    const relativeHome = home.replace(/^\/+/, '');
    const missing = `${relativeHome}/botmux-definitely-missing-${Date.now()}.md`;

    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    __testOnly_deliverFinalOutput(ds, {
      ...finalOutputMsg(),
      content: `[file](${missing})`,
    }, 'tag', 0);

    await vi.advanceTimersByTimeAsync(10);

    const cardJson = sessionReply.mock.calls[0][1] as string;
    expect(cardJson).toContain('file');
    expect(cardJson).not.toContain(missing);
    expect(cardJson).not.toContain('[file](');
  });

  it('forwards host paths and local links as written for a bot that has not turned on hideLocalAddresses', async () => {
    const restore = setHideLocalAddressesResolver(() => false);
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    try {
      const ds = makeDs();
      ds.workingDir = '/custom/project';
      const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
      __testOnly_deliverFinalOutput(ds, {
        ...finalOutputMsg(),
        content: '排查证据在 /opt/app/logs/error.log 和 /custom/project/src/main.ts:12，见 [说明](/home/alice/notes.md)，服务 http://localhost:3000/health',
      }, 'tag', 0);

      await vi.advanceTimersByTimeAsync(10);

      const cardJson = sessionReply.mock.calls[0][1] as string;
      for (const kept of ['/opt/app/logs/error.log', '/custom/project/src/main.ts:12', '[说明](/home/alice/notes.md)', 'http://localhost:3000/health']) {
        expect(cardJson).toContain(kept);
      }
      expect(cardJson).not.toContain('内部文件');
    } finally {
      restore();
    }
  });

  it('removes an inaccessible home-shaped relative link from non-isolated bridge output', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });

    const cwd = mkdtempSync(join(tmpdir(), 'botmux-bridge-relative-'));
    const relativeHome = homedir().replace(/^\/+|\/+$/g, '');
    const relativeFile = `${relativeHome}/project/a.md`;
    mkdirSync(join(cwd, relativeHome, 'project'), { recursive: true });
    writeFileSync(join(cwd, relativeFile), 'relative');
    try {
      const ds = makeDs();
      ds.workingDir = cwd;
      const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
      __testOnly_deliverFinalOutput(ds, {
        ...finalOutputMsg(),
        content: `[file](${relativeFile})`,
      }, 'tag', 0);

      await vi.advanceTimersByTimeAsync(10);

      const cardJson = sessionReply.mock.calls[0][1] as string;
      expect(cardJson).toContain('file');
      expect(cardJson).not.toContain(relativeFile);
      expect(cardJson).not.toContain('[file](');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('removes local file destinations from read-isolated bridge fallback output', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });

    const ds = makeDs();
    ds.initConfig = { readIsolation: true } as any;
    const home = homedir().replace(/\/+$/, '');
    const relativeHome = home.replace(/^\/+/, '');
    const missing = `${relativeHome}/botmux-definitely-missing-read-iso-${Date.now()}.md`;

    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    __testOnly_deliverFinalOutput(ds, {
      ...finalOutputMsg(),
      content: `[file](${missing})`,
    }, 'tag', 0);

    await vi.advanceTimersByTimeAsync(10);

    const cardJson = sessionReply.mock.calls[0][1] as string;
    expect(cardJson).toContain('file');
    expect(cardJson).not.toContain(missing);
    expect(cardJson).not.toContain('[file](');
  });

  it.each([
    ['persisted session backend', (ds: DaemonSession) => { ds.session.backendType = 'riff'; }],
    ['reconciled live backend', (ds: DaemonSession) => {
      ds.session.backendType = 'tmux';
      ds.initConfig = { backendType: 'riff' } as any;
    }],
  ])('removes local file destinations for Riff via %s', async (_source, configure) => {
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });

    const ds = makeDs();
    configure(ds);
    const home = homedir().replace(/\/+$/, '');
    const relativeHome = home.replace(/^\/+/, '');
    const missing = `${relativeHome}/botmux-definitely-missing-riff-${Date.now()}.md`;

    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    __testOnly_deliverFinalOutput(ds, {
      ...finalOutputMsg(),
      content: `[file](${missing})`,
    }, 'tag', 0);

    await vi.advanceTimersByTimeAsync(10);

    const cardJson = sessionReply.mock.calls[0][1] as string;
    expect(cardJson).toContain('file');
    expect(cardJson).not.toContain(missing);
    expect(cardJson).not.toContain('[file](');
  });

  it('removes local file destinations when sandboxing is forced globally', async () => {
    const previous = process.env.BOTMUX_SANDBOX;
    process.env.BOTMUX_SANDBOX = '1';
    try {
      const sessionReply = vi.fn(async () => 'om_reply');
      initWorkerPool({
        sessionReply,
        getSessionWorkingDir: () => '/tmp',
        getActiveCount: () => 1,
        closeSession: vi.fn(),
      });

      const ds = makeDs();
      const home = homedir().replace(/\/+$/, '');
      const relativeHome = home.replace(/^\/+/, '');
      const missing = `${relativeHome}/botmux-definitely-missing-global-sandbox-${Date.now()}.md`;

      const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
      __testOnly_deliverFinalOutput(ds, {
        ...finalOutputMsg(),
        content: `[file](${missing})`,
      }, 'tag', 0);

      await vi.advanceTimersByTimeAsync(10);

      const cardJson = sessionReply.mock.calls[0][1] as string;
      expect(cardJson).toContain('file');
      expect(cardJson).not.toContain(missing);
      expect(cardJson).not.toContain('[file](');
    } finally {
      if (previous === undefined) delete process.env.BOTMUX_SANDBOX;
      else process.env.BOTMUX_SANDBOX = previous;
    }
  });

  it('uses probe-free lexical link repair for adopt preamble cards', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });

    const ds = makeDs();
    ds.session.sandbox = true;
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    const home = homedir().replace(/\/+$/, '');
    const relativeHome = home.replace(/^\/+/, '');
    const missing = `${relativeHome}/botmux-definitely-missing-adopt-${Date.now()}.md`;

    (ds.worker as any).emit('message', {
      type: 'adopt_preamble',
      userText: 'show file',
      assistantText: `[file](${missing})`,
      turnId: 'turn-adopt',
    });
    await Promise.resolve();

    expect(sessionReply).toHaveBeenCalledTimes(1);
    const cardJson = sessionReply.mock.calls[0][1] as string;
    expect(cardJson).toContain(`[file](/${missing})`);
  });

  it('always delivers the answer as a fresh message (never PATCHes a card in place)', async () => {
    // The placeholder pending-card + its PATCH delivery were removed entirely
    // (message.patch is silent — no Feishu notification/unread). The bridge
    // final-output now unconditionally goes out as a brand-new reply.
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });

    const ds = makeDs();
    ds.session.quoteTargetId = 'om_user';

    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);

    await vi.advanceTimersByTimeAsync(10);

    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(updateMessageMock).not.toHaveBeenCalled();
    // Turn reactions are driven off message acceptance (noteTurnReceived) and
    // the idle edge (finishTurnReactions), not the bridge final-output path.
    expect(addReactionMock).not.toHaveBeenCalled();
    expect(ds.lastBridgeEmittedUuid).toBe(SCOPED_DEDUPE_KEY);
  });

  it('locks explicit VC IM fallback output and replies to its exact Lark message with one UUID', async () => {
    const sessionReply = vi.fn(async () => 'om_vc_fallback');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    ds.scope = 'chat';
    ds.session.scope = 'chat';
    ds.session.vcMeetingReceiver = {
      listenerAppId: 'listener-app', meetingId: 'meeting-im',
      memberId: 'member-im', memberEpoch: 1,
    };
    const origin = {
      listenerAppId: 'listener-app', meetingId: 'meeting-im', memberId: 'member-im',
      memberEpoch: 1, agentAppId: 'app_test', ownerBootId: 'owner-boot', ownerEpoch: 1,
      membershipGeneration: 1, sinkOwnerGeneration: 1,
      receiverSessionId: ds.session.sessionId, larkMessageId: 'om_human_a',
      replyTargetSenderOpenId: 'ou_human_a',
    };
    expect(applyVcMeetingMemberProjection(config.session.dataDir, {
      listenerAppId: origin.listenerAppId,
      meetingId: origin.meetingId,
      memberId: origin.memberId,
      memberEpoch: origin.memberEpoch,
      agentAppId: origin.agentAppId,
      ownerBootId: origin.ownerBootId,
      ownerEpoch: origin.ownerEpoch,
      role: 'minutes',
      membershipGeneration: origin.membershipGeneration,
      status: 'active',
      responseMode: 'silent',
      capabilities: ['meeting.read'],
      ownedSinks: [],
      sinkOwnerGeneration: origin.sinkOwnerGeneration,
      joinedAtIngestSeq: 0,
      receiverSessionId: origin.receiverSessionId,
      outputChatId: ds.chatId,
    })).toMatchObject({ ok: true });
    ds.session.vcMeetingImTurnOrigins = { om_human_a: origin };
    const msg = {
      ...finalOutputMsg(),
      content: 'safe body <at id="ou_injected">Injected</at>',
      turnId: 'om_human_a',
      lastUuid: 'bridge-a',
    };
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;

    __testOnly_deliverFinalOutput(ds, msg, 'tag', 0);
    await vi.advanceTimersByTimeAsync(10);
    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(sessionReply.mock.calls[0][4]).toBe('om_human_a');
    expect(sessionReply.mock.calls[0][5]).toMatchObject({
      quoteMessageId: 'om_human_a',
      uuid: expect.stringMatching(/^vcp_[0-9a-f]+$/),
      sourceSessionId: ds.session.sessionId,
      suppressHook: true,
    });
    const cardJson = sessionReply.mock.calls[0][1] as string;
    expect(cardJson).not.toContain('ou_human_a');
    expect(cardJson).not.toContain('<at');
    expect(cardJson).toContain('＜at');
    const providerUuid = sessionReply.mock.calls[0][5].uuid;
    expect(listVcMeetingListenerMessageIds(config.session.dataDir, {
      listenerAppId: origin.listenerAppId,
      meetingId: origin.meetingId,
      targetChatId: ds.chatId,
    })).toEqual(['om_vc_fallback']);

    // A daemon/worker replay sees the terminal ledger and performs no second
    // provider call. A changed replay is also suppressed: first output wins.
    __testOnly_deliverFinalOutput(ds, { ...msg, lastUuid: 'bridge-replay' }, 'tag', 0);
    await vi.advanceTimersByTimeAsync(10);
    expect(sessionReply).toHaveBeenCalledTimes(1);
    __testOnly_deliverFinalOutput(ds, {
      ...msg,
      content: 'changed fallback answer',
      lastUuid: 'bridge-changed',
    }, 'tag', 0);
    await vi.advanceTimersByTimeAsync(10);
    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(providerUuid).toBeTruthy();
  });

  it('unwraps a stale automatic meeting envelope before replying to a human listener-chat question', async () => {
    const sessionReply = vi.fn(async () => 'om_vc_direct_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    ds.scope = 'chat';
    ds.session.scope = 'chat';
    ds.session.vcMeetingReceiver = {
      listenerAppId: 'listener-app', meetingId: 'meeting-im-envelope',
      memberId: 'member-im-envelope', memberEpoch: 1,
    };
    const origin = {
      listenerAppId: 'listener-app', meetingId: 'meeting-im-envelope', memberId: 'member-im-envelope',
      memberEpoch: 1, agentAppId: 'app_test', ownerBootId: 'owner-boot', ownerEpoch: 1,
      membershipGeneration: 1, sinkOwnerGeneration: 1,
      receiverSessionId: ds.session.sessionId, larkMessageId: 'om_human_envelope',
    };
    expect(applyVcMeetingMemberProjection(config.session.dataDir, {
      listenerAppId: origin.listenerAppId,
      meetingId: origin.meetingId,
      memberId: origin.memberId,
      memberEpoch: origin.memberEpoch,
      agentAppId: origin.agentAppId,
      ownerBootId: origin.ownerBootId,
      ownerEpoch: origin.ownerEpoch,
      role: 'minutes',
      membershipGeneration: origin.membershipGeneration,
      status: 'active',
      responseMode: 'silent',
      capabilities: ['meeting.read'],
      ownedSinks: [],
      sinkOwnerGeneration: origin.sinkOwnerGeneration,
      joinedAtIngestSeq: 0,
      receiverSessionId: origin.receiverSessionId,
      outputChatId: ds.chatId,
    })).toMatchObject({ ok: true });
    ds.session.vcMeetingImTurnOrigins = { om_human_envelope: origin };
    const msg = {
      ...finalOutputMsg(),
      content: JSON.stringify({
        decision: 'publish',
        content: '请根据当前已启用的能力处理会议相关请求。',
      }),
      turnId: 'om_human_envelope',
      lastUuid: 'bridge-human-envelope',
    };
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;

    __testOnly_deliverFinalOutput(ds, msg, 'tag', 0);
    await vi.advanceTimersByTimeAsync(10);

    expect(sessionReply).toHaveBeenCalledTimes(1);
    const cardJson = sessionReply.mock.calls[0][1] as string;
    expect(cardJson).toContain('请根据当前已启用的能力处理会议相关请求。');
    expect(cardJson).not.toContain('&quot;decision&quot;');
    expect(cardJson).not.toContain('publish');
    expect(sessionReply.mock.calls[0][5]).toMatchObject({
      quoteMessageId: 'om_human_envelope',
    });
  });

  it('blocks the plain fallback when VC IM authority expires during a withdrawn quote request', async () => {
    let plainFallbackCalls = 0;
    const sessionReply = vi.fn(async (...args: any[]) => {
      const opts = args[5] as {
        beforeQuoteFallback?: () => void | Promise<void>;
      } | undefined;
      // Model the exact daemon sequence: the quote RPC was already in flight,
      // then the member was removed before Lark answered "withdrawn".
      expect(applyVcMeetingMemberProjection(config.session.dataDir, {
        listenerAppId: 'listener-app', meetingId: 'meeting-im-race',
        memberId: 'member-im-race', memberEpoch: 1,
        agentAppId: 'app_test', ownerBootId: 'owner-boot', ownerEpoch: 1,
        role: 'minutes', membershipGeneration: 2, status: 'removed',
        responseMode: 'silent', capabilities: ['meeting.read'], ownedSinks: [],
        sinkOwnerGeneration: 1, joinedAtIngestSeq: 0,
        receiverSessionId: 'sid-final-out', outputChatId: 'oc_chat',
      })).toMatchObject({ ok: true });
      await opts?.beforeQuoteFallback?.();
      plainFallbackCalls += 1;
      return 'om_forbidden_fallback';
    });
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    ds.scope = 'chat';
    ds.session.scope = 'chat';
    ds.session.vcMeetingReceiver = {
      listenerAppId: 'listener-app', meetingId: 'meeting-im-race',
      memberId: 'member-im-race', memberEpoch: 1,
    };
    const origin = {
      listenerAppId: 'listener-app', meetingId: 'meeting-im-race',
      memberId: 'member-im-race', memberEpoch: 1,
      agentAppId: 'app_test', ownerBootId: 'owner-boot', ownerEpoch: 1,
      membershipGeneration: 1, sinkOwnerGeneration: 1,
      receiverSessionId: ds.session.sessionId, larkMessageId: 'om_human_race',
    };
    expect(applyVcMeetingMemberProjection(config.session.dataDir, {
      ...origin,
      role: 'minutes', status: 'active', responseMode: 'silent',
      capabilities: ['meeting.read'], ownedSinks: [], joinedAtIngestSeq: 0,
      outputChatId: ds.chatId,
    })).toMatchObject({ ok: true });
    ds.session.vcMeetingImTurnOrigins = { om_human_race: origin };

    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    __testOnly_deliverFinalOutput(ds, {
      ...finalOutputMsg(),
      turnId: 'om_human_race',
      lastUuid: 'bridge-race',
    }, 'tag', 0);
    await vi.advanceTimersByTimeAsync(10);

    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(plainFallbackCalls).toBe(0);
    expect(ds.lastBridgeEmittedUuid).toBeUndefined();
    const actions = listVcMeetingActions(config.session.dataDir, {
      listenerAppId: origin.listenerAppId,
      meetingId: origin.meetingId,
    });
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ status: 'attempting', attemptCount: 1 });
    expect(actions[0]).not.toHaveProperty('externalRefs.messageId');
  });

  it('indexes a successful ordinary meeting-delivery fallback output', async () => {
    const sessionReply = vi.fn(async () => 'om_meeting_fallback');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    ds.scope = 'chat';
    ds.session.scope = 'chat';
    ds.session.vcMeetingReceiver = {
      listenerAppId: 'listener-app', meetingId: 'meeting-1',
      memberId: 'member-1', memberEpoch: 1,
    };
    seedReceiverReceipt('listener_thread');
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    __testOnly_deliverFinalOutput(ds, {
      ...listenerFinalOutputMsg(),
      turnId: 'delivery-stable-key',
      dispatchAttempt: 1,
    }, 'tag', 0);

    await vi.advanceTimersByTimeAsync(10);

    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(sessionReply.mock.calls[0][1]).toContain('final answer');
    expect(sessionReply.mock.calls[0][1]).not.toContain('decision');
    expect(sessionReply.mock.calls[0][1]).not.toContain('botmux_skill_feedback');
    expect(sessionReply.mock.calls[0][5]).toMatchObject({
      uuid: expect.stringMatching(/^vcp_[0-9a-f]+$/),
      sourceSessionId: ds.session.sessionId,
      suppressHook: true,
    });
    expect(listVcMeetingListenerMessageIds(config.session.dataDir, {
      listenerAppId: 'listener-app',
      meetingId: 'meeting-1',
      targetChatId: ds.chatId,
    })).toEqual(['om_meeting_fallback']);
    const { getSkillFeedbackStore } = await import('../src/services/skill-feedback-store.js');
    expect(await (await getSkillFeedbackStore(config.session.dataDir)).findDeliveryByPlatformMessage(
      'lark', ds.larkAppId, 'om_meeting_fallback',
    )).toBeUndefined();
  });

  it('delivers a listener-thread result when the receiver uses its dedicated active-session key', async () => {
    const sessionReply = vi.fn(async () => 'om_vc_receiver_fallback');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    ds.scope = 'chat';
    ds.session.scope = 'chat';
    ds.session.vcMeetingReceiver = {
      listenerAppId: 'listener-app',
      meetingId: 'meeting-1',
      memberId: 'member-1',
      memberEpoch: 1,
    };
    seedReceiverReceipt('listener_thread');
    setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', {
      ...listenerFinalOutputMsg(),
      sessionId: ds.session.sessionId,
      turnId: 'delivery-stable-key',
      dispatchAttempt: 1,
    } satisfies Extract<WorkerToDaemon, { type: 'final_output' }>);
    await vi.advanceTimersByTimeAsync(10);

    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(listVcMeetingListenerMessageIds(config.session.dataDir, {
      listenerAppId: 'listener-app',
      meetingId: 'meeting-1',
      targetChatId: ds.chatId,
    })).toEqual(['om_vc_receiver_fallback']);
  });

  it('treats a valid skip decision as a successful no-message outcome', async () => {
    const sessionReply = vi.fn(async () => 'om_forbidden');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    ds.scope = 'chat';
    ds.session.scope = 'chat';
    ds.session.vcMeetingReceiver = {
      listenerAppId: 'listener-app', meetingId: 'meeting-1',
      memberId: 'member-1', memberEpoch: 1,
    };
    seedReceiverReceipt('listener_thread');
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    __testOnly_deliverFinalOutput(ds, {
      ...listenerFinalOutputMsg(),
      content: '{"decision":"skip"}',
      turnId: 'delivery-stable-key',
      dispatchAttempt: 1,
    }, 'tag', 0);

    await vi.advanceTimersByTimeAsync(10);

    expect(sessionReply).not.toHaveBeenCalled();
    expect(ds.lastBridgeEmittedUuid).toBe(SCOPED_DEDUPE_KEY);
    expect(listVcMeetingActions(config.session.dataDir, {
      listenerAppId: 'listener-app', meetingId: 'meeting-1',
    })).toEqual([]);
  });

  it('fails closed on a malformed automatic listener control envelope', async () => {
    const sessionReply = vi.fn(async () => 'om_forbidden');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    ds.scope = 'chat';
    ds.session.scope = 'chat';
    ds.session.vcMeetingReceiver = {
      listenerAppId: 'listener-app', meetingId: 'meeting-1',
      memberId: 'member-1', memberEpoch: 1,
    };
    seedReceiverReceipt('listener_thread');
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    __testOnly_deliverFinalOutput(ds, {
      ...finalOutputMsg(),
      content: '暂无重要更新',
      turnId: 'delivery-stable-key',
      dispatchAttempt: 1,
    }, 'tag', 0);

    await vi.advanceTimersByTimeAsync(10);

    expect(sessionReply).not.toHaveBeenCalled();
    expect(listVcMeetingListenerMessageIds(config.session.dataDir, {
      listenerAppId: 'listener-app', meetingId: 'meeting-1', targetChatId: ds.chatId,
    })).toEqual([]);
  });

  it('reuses one provider UUID when a listener reply is accepted before crash reconciliation', async () => {
    const providerMessages = new Map<string, string>();
    let crashAfterFirstAccept = true;
    const sessionReply = vi.fn(async (...args: any[]) => {
      const uuid = args[5]?.uuid as string;
      expect(uuid).toMatch(/^vcp_[0-9a-f]+$/);
      const messageId = providerMessages.get(uuid) ?? 'om_provider_once';
      providerMessages.set(uuid, messageId);
      if (crashAfterFirstAccept) {
        crashAfterFirstAccept = false;
        throw new Error('simulated daemon crash after provider accepted UUID');
      }
      return messageId;
    });
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    ds.scope = 'chat';
    ds.session.scope = 'chat';
    ds.session.vcMeetingReceiver = {
      listenerAppId: 'listener-app', meetingId: 'meeting-1',
      memberId: 'member-1', memberEpoch: 1,
    };
    seedReceiverReceipt('listener_thread');
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    const first = {
      ...listenerFinalOutputMsg(),
      turnId: 'delivery-stable-key',
      dispatchAttempt: 1,
      lastUuid: 'bridge-attempt-1',
    };
    __testOnly_deliverFinalOutput(ds, first, 'tag', 0);
    await vi.advanceTimersByTimeAsync(10);
    expect(sessionReply).toHaveBeenCalledTimes(1);

    const deliveryKey = {
      listenerAppId: 'listener-app', meetingId: 'meeting-1',
      memberId: 'member-1', memberEpoch: 1,
      deliveryKey: 'delivery-stable-key',
    };
    expect(markVcMeetingDeliveryAmbiguous(config.session.dataDir, deliveryKey, {
      workerGeneration: 1,
      dispatchAttempt: 1,
    })).toMatchObject({ ok: true, receipt: { status: 'ambiguous' } });
    expect(markVcMeetingDeliveryDispatched(config.session.dataDir, deliveryKey, {
      receiverBootId: 'receiver-boot-2',
      workerGeneration: 2,
    })).toMatchObject({ ok: true, receipt: { dispatchAttempt: 2 } });

    __testOnly_deliverFinalOutput(ds, {
      ...first,
      content: JSON.stringify({
        decision: 'publish',
        content: 'changed replay answer must not create another effect',
      }),
      dispatchAttempt: 2,
      lastUuid: 'bridge-attempt-2',
    }, 'tag', 0);
    await vi.advanceTimersByTimeAsync(10);

    expect(sessionReply).toHaveBeenCalledTimes(2);
    const firstUuid = sessionReply.mock.calls[0][5].uuid;
    expect(sessionReply.mock.calls[1][5].uuid).toBe(firstUuid);
    expect(sessionReply.mock.calls[0][5]).toMatchObject({ suppressHook: true });
    expect(sessionReply.mock.calls[1][5]).toMatchObject({ suppressHook: true });
    expect(providerMessages).toEqual(new Map([[firstUuid, 'om_provider_once']]));
    expect(listVcMeetingActions(config.session.dataDir, {
      listenerAppId: 'listener-app',
      meetingId: 'meeting-1',
    })).toEqual([
      expect.objectContaining({
        status: 'succeeded',
        providerKey: firstUuid,
        externalRefs: { messageId: 'om_provider_once' },
      }),
    ]);
  });

  it('does not emit a delayed final output after the delivery failed terminally', async () => {
    const sessionReply = vi.fn(async () => 'om_forbidden_output');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    ds.scope = 'chat';
    ds.session.scope = 'chat';
    ds.session.vcMeetingReceiver = {
      listenerAppId: 'listener-app', meetingId: 'meeting-1',
      memberId: 'member-1', memberEpoch: 1,
    };
    seedReceiverReceipt('listener_thread');
    expect(failVcMeetingDelivery(config.session.dataDir, {
      listenerAppId: 'listener-app', meetingId: 'meeting-1',
      memberId: 'member-1', memberEpoch: 1,
      deliveryKey: 'delivery-stable-key',
    }, {
      kind: 'terminal',
      workerGeneration: 1,
      dispatchAttempt: 1,
      errorCode: 'turn_cancelled',
      pauseStream: true,
    })).toMatchObject({ ok: true, receipt: { status: 'failed_terminal' } });

    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    __testOnly_deliverFinalOutput(ds, {
      ...finalOutputMsg(),
      turnId: 'delivery-stable-key',
      dispatchAttempt: 1,
    }, 'tag', 0);
    await vi.advanceTimersByTimeAsync(10);

    expect(sessionReply).not.toHaveBeenCalled();
    expect(listVcMeetingListenerMessageIds(config.session.dataDir, {
      listenerAppId: 'listener-app', meetingId: 'meeting-1', targetChatId: ds.chatId,
    })).toEqual([]);
  });

  it('recovers a doc-comment destination from persisted per-turn state after restart', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });

    const ds = makeDs();
    ds.scope = 'chat';
    ds.chatId = 'doc:doc-token';
    ds.session.scope = 'chat';
    ds.session.chatId = 'doc:doc-token';
    ds.session.docCommentTargets = {
      'turn-1': {
        fileToken: 'doc-token',
        fileType: 'docx',
        commentId: 'comment-1',
        turnId: 'turn-1',
        replyId: 'reply-1',
        reactionId: 'reaction-1',
      },
    };

    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);
    await vi.advanceTimersByTimeAsync(10);

    expect(replyToDocCommentMock).toHaveBeenCalledTimes(1);
    expect(sessionReply).not.toHaveBeenCalled();
    expect(ds.session.docCommentTargets).toBeUndefined();
    expect(removeCommentReactionMock).toHaveBeenCalledTimes(1);
    expect(addCommentReactionCheckedMock).toHaveBeenCalledWith(
      ds.larkAppId,
      { fileToken: 'doc-token', fileType: 'docx' },
      'comment-1',
      'reply-1',
      'DONE',
      { tenantOnly: true },
    );
    expect(ds.lastBridgeEmittedUuid).toBe(SCOPED_DEDUPE_KEY);
  });

  it('cleans a pre-upgrade persisted Typing target that has no reaction metadata', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });

    const ds = makeDs();
    ds.scope = 'chat';
    ds.chatId = 'doc:doc-token';
    ds.session.scope = 'chat';
    ds.session.chatId = 'doc:doc-token';
    ds.session.docCommentTargets = {
      'turn-1': {
        fileToken: 'doc-token',
        fileType: 'docx',
        commentId: 'comment-1',
        turnId: 'turn-1',
        replyId: 'reply-1',
      },
    };

    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);
    await vi.advanceTimersByTimeAsync(10);

    expect(removeCommentReactionMock).toHaveBeenCalledWith(
      ds.larkAppId,
      { fileToken: 'doc-token', fileType: 'docx' },
      'comment-1',
      'reply-1',
      'Typing',
      { identity: undefined },
    );
    expect(addCommentReactionCheckedMock).toHaveBeenCalledWith(
      ds.larkAppId,
      { fileToken: 'doc-token', fileType: 'docx' },
      'comment-1',
      'reply-1',
      'DONE',
      { tenantOnly: true },
    );
  });

  it('cleans an attempted reaction whose admission result was unknown', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });

    const ds = makeDs();
    ds.scope = 'chat';
    ds.chatId = 'doc:doc-token';
    ds.session.scope = 'chat';
    ds.session.chatId = 'doc:doc-token';
    ds.session.docCommentTargets = {
      'turn-1': {
        fileToken: 'doc-token',
        fileType: 'docx',
        commentId: 'comment-1',
        turnId: 'turn-1',
        replyId: 'reply-1',
        reactionType: 'Typing',
      },
    };

    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);
    await vi.advanceTimersByTimeAsync(10);

    expect(removeCommentReactionMock).toHaveBeenCalledWith(
      ds.larkAppId,
      { fileToken: 'doc-token', fileType: 'docx' },
      'comment-1',
      'reply-1',
      'Typing',
      { identity: undefined },
    );
    expect(addCommentReactionCheckedMock).toHaveBeenCalledWith(
      ds.larkAppId,
      { fileToken: 'doc-token', fileType: 'docx' },
      'comment-1',
      'reply-1',
      'DONE',
      { tenantOnly: true },
    );
  });

  it('follows custom doneReactionEmoji and silentTurnReactions on doc-comment final_output', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const { getBot } = await import('../src/bot-registry.js');
    const defaultBotImpl = vi.mocked(getBot).getMockImplementation();
    try {
      vi.mocked(getBot).mockImplementation(() => ({
        config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code', doneReactionEmoji: 'THANKS' },
        botName: 'TestBot',
        botOpenId: 'ou_bot',
      } as any));

      const ds = makeDs();
      ds.session.docCommentTargets = {
        'turn-1': {
          fileToken: 'doc-token',
          fileType: 'docx',
          commentId: 'comment-1',
          turnId: 'turn-1',
          replyId: 'reply-1',
          reactionType: 'GoGoGo',
          reactionIdentity: 'tenant',
        },
      };

      const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
      __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);
      await vi.advanceTimersByTimeAsync(10);

      expect(removeCommentReactionMock).toHaveBeenCalledWith(
        ds.larkAppId,
        { fileToken: 'doc-token', fileType: 'docx' },
        'comment-1',
        'reply-1',
        'GoGoGo',
        { identity: 'tenant' },
      );
      expect(addCommentReactionCheckedMock).toHaveBeenCalledWith(
        ds.larkAppId,
        { fileToken: 'doc-token', fileType: 'docx' },
        'comment-1',
        'reply-1',
        'THANKS',
        { tenantOnly: true },
      );

      removeCommentReactionMock.mockClear();
      addCommentReactionCheckedMock.mockClear();
      vi.mocked(getBot).mockImplementation(() => ({
        config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code', silentTurnReactions: true },
        botName: 'TestBot',
        botOpenId: 'ou_bot',
      } as any));
      const silentDs = makeDs();
      silentDs.session.docCommentTargets = {
        'turn-1': {
          fileToken: 'doc-token',
          fileType: 'docx',
          commentId: 'comment-1',
          turnId: 'turn-1',
          replyId: 'reply-1',
          reactionType: '',
        },
      };
      __testOnly_deliverFinalOutput(silentDs, finalOutputMsg(), 'tag', 0);
      await vi.advanceTimersByTimeAsync(10);

      expect(removeCommentReactionMock).not.toHaveBeenCalled();
      expect(addCommentReactionCheckedMock).not.toHaveBeenCalled();
    } finally {
      if (defaultBotImpl) vi.mocked(getBot).mockImplementation(defaultBotImpl);
    }
  });

  it('consumes doc-comment turn state after posting even when reaction cleanup fails', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    removeCommentReactionMock.mockRejectedValueOnce(new Error('reaction already gone'));

    const ds = makeDs();
    const target = {
      fileToken: 'doc-token',
      fileType: 'docx',
      commentId: 'comment-1',
      replyId: 'reply-1',
      reactionId: 'reaction-1',
    };
    ds.docCommentTurns = new Map([['turn-1', target]]);
    ds.session.docCommentTargets = {
      'turn-1': { ...target, turnId: 'turn-1' },
    };

    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);
    await vi.advanceTimersByTimeAsync(20_000);

    expect(replyToDocCommentMock).toHaveBeenCalledTimes(1);
    expect(sessionReply).not.toHaveBeenCalled();
    expect(ds.docCommentTurns).toBeUndefined();
    expect(ds.session.docCommentTargets).toBeUndefined();
    expect(updateSessionMock).toHaveBeenCalledWith(ds.session);
    expect(addCommentReactionCheckedMock).toHaveBeenCalledWith(
      ds.larkAppId,
      { fileToken: 'doc-token', fileType: 'docx' },
      'comment-1',
      'reply-1',
      'DONE',
      { tenantOnly: true },
    );
    expect(ds.lastBridgeEmittedUuid).toBe(SCOPED_DEDUPE_KEY);
  });

  it('never posts a fallback card for a doc-native session without a safe comment target', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });

    const ds = makeDs();
    ds.scope = 'chat';
    ds.chatId = 'doc:doc-token';
    ds.session.scope = 'chat';
    ds.session.chatId = 'doc:doc-token';

    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);
    await vi.advanceTimersByTimeAsync(10);

    expect(replyToDocCommentMock).not.toHaveBeenCalled();
    expect(sessionReply).not.toHaveBeenCalled();
    expect(ds.lastBridgeEmittedUuid).toBe(SCOPED_DEDUPE_KEY);
  });

  it('retries on transient failure and commits after success', async () => {
    const sessionReply = vi
      .fn()
      .mockRejectedValueOnce(new Error('transient 1'))
      .mockRejectedValueOnce(new Error('transient 2'))
      .mockResolvedValueOnce('om_reply');
    const closeSession = vi.fn();
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession,
    });

    const ds = makeDs();
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);

    // Attempt 1 (delay 0)
    await vi.advanceTimersByTimeAsync(10);
    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(ds.lastBridgeEmittedUuid).toBeUndefined();

    // Attempt 2 (delay 5000)
    await vi.advanceTimersByTimeAsync(5000);
    expect(sessionReply).toHaveBeenCalledTimes(2);
    expect(ds.lastBridgeEmittedUuid).toBeUndefined();

    // Attempt 3 (delay 15000)
    await vi.advanceTimersByTimeAsync(15000);
    expect(sessionReply).toHaveBeenCalledTimes(3);
    expect(ds.lastBridgeEmittedUuid).toBe(SCOPED_DEDUPE_KEY);
    expect(getSessionUsageSnapshot).toHaveBeenCalledTimes(1);
    expect(getSessionUsageSnapshot).toHaveBeenCalledWith({
      cliId: 'claude-code',
      sessionId: 'sid-final-out',
      cliSessionId: 'claude-session-xyz',
      cwd: '/tmp',
      larkAppId: 'app_test',
      fresh: true,
    });
    const cards = sessionReply.mock.calls.map(call => call[1] as string);
    expect(new Set(cards)).toHaveLength(1);
    expect(cards[0]).toContain('上下文 12.3K/100K (12%)');
    // Reply-card footer is context-only now; the cumulative token line is not
    // rendered here (it lives on the live streaming card).
    expect(cards[0]).not.toContain('Token ↑');
  });

  it('keeps a stable Lark uuid across ordinary final_output retries so an ambiguous first attempt cannot duplicate the answer', async () => {
    // Regression (duplicate-reply incident): the daemon retries final_output
    // delivery up to 3 times on transient failure. The ordinary (non-VC,
    // non-Codex-App) path used to carry NO Lark `uuid`, so an ambiguous first
    // attempt — the server accepted the reply but the client saw a network
    // error — created a brand-new copy on each retry. With 3 attempts the
    // user saw the same answer up to 3 times. Every retry must now carry one
    // stable uuid so the Feishu server (uuid field, 1h idempotent TTL)
    // collapses retries into the original message.
    const sessionReply = vi
      .fn()
      .mockRejectedValueOnce(new Error('ambiguous: server accepted, response lost'))
      .mockResolvedValueOnce('om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });

    const ds = makeDs();
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);

    // Attempt 1 (delay 0) — ambiguous failure.
    await vi.advanceTimersByTimeAsync(10);
    expect(sessionReply).toHaveBeenCalledTimes(1);
    // Attempt 2 (delay 5000) — success, carrying the SAME uuid as attempt 1.
    await vi.advanceTimersByTimeAsync(5000);
    expect(sessionReply).toHaveBeenCalledTimes(2);

    const firstOpts = sessionReply.mock.calls[0][5] as { uuid?: string } | undefined;
    const secondOpts = sessionReply.mock.calls[1][5] as { uuid?: string } | undefined;
    expect(firstOpts?.uuid).toMatch(/^bf_[0-9a-f]{46}$/);
    expect(secondOpts?.uuid).toBe(firstOpts!.uuid);
    expect(ds.lastBridgeEmittedUuid).toBe(SCOPED_DEDUPE_KEY);
  });

  it('derives a distinct Lark uuid per ordinary turn so different answers are never collapsed', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });

    const ds = makeDs();
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);
    __testOnly_deliverFinalOutput(
      ds,
      { ...finalOutputMsg(), lastUuid: 'uuid-2', turnId: 'turn-2' },
      'tag',
      0,
    );
    await vi.advanceTimersByTimeAsync(10);

    expect(sessionReply).toHaveBeenCalledTimes(2);
    const firstUuid = (sessionReply.mock.calls[0][5] as { uuid?: string }).uuid;
    const secondUuid = (sessionReply.mock.calls[1][5] as { uuid?: string }).uuid;
    expect(firstUuid).toMatch(/^bf_[0-9a-f]{46}$/);
    expect(secondUuid).toMatch(/^bf_[0-9a-f]{46}$/);
    expect(secondUuid).not.toBe(firstUuid);
  });

  it('reads a sandboxed Claude transcript through the daemon reply-card boundary', async () => {
    const actualCostCalculator =
      await vi.importActual<typeof import('../src/core/cost-calculator.js')>(
        '../src/core/cost-calculator.js',
      );
    vi.mocked(getSessionUsageSnapshot)
      .mockImplementationOnce(actualCostCalculator.getSessionUsageSnapshot);

    const sandboxRoot = mkdtempSync(join(tmpdir(), 'botmux-card-usage-sandbox-'));
    const previousSessionDataDir = process.env.SESSION_DATA_DIR;
    try {
      process.env.SESSION_DATA_DIR = join(sandboxRoot, 'data');
      const transcriptDir = join(
        sandboxRoot,
        'bots',
        'app_test',
        'claude',
        'projects',
        realpathSync('/tmp').replace(/[^A-Za-z0-9-]/g, '-'),
      );
      mkdirSync(transcriptDir, { recursive: true });
      writeFileSync(
        join(transcriptDir, 'claude-session-xyz.jsonl'),
        JSON.stringify({
          type: 'assistant',
          message: {
            model: 'claude-sonnet-test',
            usage: {
              input_tokens: 100,
              output_tokens: 20,
              cache_read_input_tokens: 10,
              cache_creation_input_tokens: 5,
            },
          },
        }) + '\n',
      );

      expect(getDaemonReplyCardUsageSnapshot(makeDs())).toMatchObject({
        context: { usedTokens: 115 },
        tokens: { in: 115, out: 20 },
      });
    } finally {
      if (previousSessionDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = previousSessionDataDir;
      rmSync(sandboxRoot, { recursive: true, force: true });
    }
  });

  it('reads a sandboxed Codex rollout through the daemon reply-card boundary', async () => {
    const actualCostCalculator =
      await vi.importActual<typeof import('../src/core/cost-calculator.js')>(
        '../src/core/cost-calculator.js',
      );
    vi.mocked(getSessionUsageSnapshot)
      .mockImplementationOnce(actualCostCalculator.getSessionUsageSnapshot);

    const sandboxRoot = mkdtempSync(join(tmpdir(), 'botmux-card-usage-codex-'));
    const previousSessionDataDir = process.env.SESSION_DATA_DIR;
    const codexSid = '019dd80d-d922-7a11-8339-0208d8c5b4ef';
    try {
      process.env.SESSION_DATA_DIR = join(sandboxRoot, 'data');
      const rolloutDir = join(
        sandboxRoot,
        'bots',
        'app_test',
        'codex',
        'sessions',
        '2026',
        '07',
        '29',
      );
      mkdirSync(rolloutDir, { recursive: true });
      writeFileSync(
        join(rolloutDir, `rollout-2026-07-29T12-00-00-${codexSid}.jsonl`),
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: {
                input_tokens: 1_000,
                cached_input_tokens: 400,
                output_tokens: 50,
              },
              last_token_usage: { total_tokens: 250 },
              model_context_window: 2_000,
            },
          },
        }) + '\n',
      );
      const ds = makeDs();
      ds.session.cliId = 'codex';
      ds.session.cliSessionId = codexSid;

      expect(getDaemonReplyCardUsageSnapshot(ds)).toMatchObject({
        context: { usedTokens: 250, windowTokens: 2_000, percentUsed: 13 },
        tokens: { in: 1_000, out: 50 },
      });
    } finally {
      if (previousSessionDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = previousSessionDataDir;
      rmSync(sandboxRoot, { recursive: true, force: true });
    }
  });

  it('observes native starts per worker generation and exact dispatch attempt', async () => {
    const bot = getBot('app_test');
    bot.config.showReplyTiming = true;
    bot.config.replyFooterEnabled = false;
    vi.mocked(getBot).mockReturnValue(bot);
    const ds = makeDs();
    ds.workerGeneration = 1; ds.session.workerGeneration = 1;
    ds.turnReceivedAtMs = new Map([['turn-observed', Date.now() - 6000]]);
    initWorkerPool({ sessionReply: vi.fn(async () => 'om_reply'), getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    (ds.worker as any).emit('message', { type: 'turn_execution_started', turnId: 'turn-observed', startedAtMs: Date.now() - 4000 });
    await vi.advanceTimersByTimeAsync(0);
    const snapshot = getDaemonReplyCardRenderSnapshot(ds, { turnId: 'turn-observed' });
    expect(snapshot.timing).toEqual({ executionDurationMs: 4000, waitingDurationMs: 2000, executionInProgress: true });
    expect(snapshot.footerPreferences.replyFooterEnabled).toBe(false);
    expect(snapshot.usage).not.toHaveProperty('replyFooter');
    expect(getDaemonReplyCardRenderSnapshot(ds, { turnId: 'other' }).timing).toBeUndefined();
    expect(getDaemonReplyCardRenderSnapshot(ds, { turnId: 'turn-observed', dispatchAttempt: 2 }).timing).toBeUndefined();
    ds.workerGeneration = (ds.workerGeneration ?? 0) + 1; ds.session.workerGeneration = ds.workerGeneration;
    (ds.worker as any).emit('message', { type: 'turn_execution_started', turnId: 'turn-observed', startedAtMs: Date.now() - 1000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(getDaemonReplyCardRenderSnapshot(ds, { turnId: 'turn-observed' }).timing).toBeUndefined();
  });

  it('freezes timing and the short session ID across final reply retries', async () => {
    const bot = getBot('app_test'); bot.config.showReplyTiming = true;
    bot.config.replyFooterSession = true;
    vi.mocked(getBot).mockReturnValue(bot);
    const sessionReply = vi.fn().mockRejectedValueOnce(new Error('transient')).mockResolvedValue('om_reply');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    ds.turnReceivedAtMs = new Map([['turn-1', Date.now() - 7000]]);
    const msg = { ...finalOutputMsg(), durationMs: 5000, executionStartedAtMs: Date.now() - 5000 };
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    __testOnly_deliverFinalOutput(ds, msg, 'tag', 0);
    await vi.advanceTimersByTimeAsync(0);
    bot.config.showReplyTiming = false;
    bot.config.replyFooterSession = false;
    bot.config.replyFooterEnabled = false;
    await vi.advanceTimersByTimeAsync(5000);
    expect(sessionReply).toHaveBeenCalledTimes(2);
    expect(sessionReply.mock.calls[0][1]).toContain(`sid: ${ds.session.sessionId.slice(0, 8)}`);
    expect(sessionReply.mock.calls[0][1]).toContain('5.0');
    expect(sessionReply.mock.calls[0][1]).toContain('2.0');
    expect(sessionReply.mock.calls[1][1]).toBe(sessionReply.mock.calls[0][1]);
  });

  it('freezes the session name with the short ID across final reply retries', async () => {
    const bot = getBot('app_test');
    bot.config.replyFooterSession = true;
    vi.mocked(getBot).mockReturnValue(bot);
    const sessionReply = vi.fn().mockRejectedValueOnce(new Error('transient')).mockResolvedValue('om_reply');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    ds.session.title = '接口改造·v2';
    ds.session.titleSource = 'dashboard';
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);
    await vi.advanceTimersByTimeAsync(0);
    // 重试用首次冻结的快照，期间改名不影响已发出的卡。
    ds.session.title = '改过的名字';
    await vi.advanceTimersByTimeAsync(5000);
    expect(sessionReply).toHaveBeenCalledTimes(2);
    expect(sessionReply.mock.calls[0][1]).toContain('\u2063\u2063接口改造·v2\u2063\u2063');
    expect(sessionReply.mock.calls[0][1]).not.toContain(`sid: ${ds.session.sessionId.slice(0, 8)}`);
    expect(sessionReply.mock.calls[1][1]).toBe(sessionReply.mock.calls[0][1]);
    expect(sessionReply.mock.calls[1][1]).not.toContain('改过的名字');
  });

  it('keeps the session name out when daemon final PATCHes a cross-topic unified card', async () => {
    vi.useRealTimers();
    const NAME = '跨话题会话名';
    const bot = getBot('app_test');
    bot.config.replyCardMode = 'unified';
    bot.config.replyFooterSession = true;
    vi.mocked(getBot).mockReturnValue(bot);
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.scope = 'thread';
    ds.session.scope = 'thread';
    ds.session.cliId = 'claude-code';
    ds.session.title = NAME;
    ds.session.titleSource = 'user';
    ds.currentTurnId = 'om_cross_topic_turn';
    const key = { larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId: ds.currentTurnId };
    const { TurnReplyCardStore } = await import('../src/services/turn-reply-card.js');
    const store = new TurnReplyCardStore(config.session.dataDir);
    await store.prepare(key, { mode: 'unified', chatId: ds.chatId, rootId: ds.session.rootMessageId });
    // Same durable shape as a CLI progress created by --reply-to in another topic.
    await store.update(key, { kind: 'progress', text: 'cross-topic progress' }, {
      render: () => JSON.stringify({ schema: '2.0', body: { elements: [] } }),
      send: async () => 'om_foreign_card',
      patch: async () => undefined,
      beforeEffect: () => undefined,
      isWithdrawn: () => false,
      deliveredTarget: () => ({ mode: 'quote', rootMessageId: 'om_other_topic_msg' }),
    });
    const sessionReply = vi.fn(async () => 'om_unexpected_create');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    __testOnly_deliverFinalOutput(ds, { type: 'final_output', kind: 'bridge', content: 'daemon final',
      lastUuid: 'cross-topic-final', turnId: ds.currentTurnId }, 'tag', 0);
    await vi.waitFor(() => expect(store.read(key)?.finalDelivered).toBe(true), { timeout: 5000 });
    const foreignPatches = updateMessageMock.mock.calls.filter(call => call[1] === 'om_foreign_card');
    expect(foreignPatches.length).toBeGreaterThan(0);
    expect(JSON.stringify(foreignPatches)).not.toContain(NAME);
    expect(JSON.stringify(foreignPatches)).toContain('sid: sid-fina');
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('keeps the entire footer hidden across daemon final-output retries', async () => {
    const bot = getBot('app_test');
    bot.config.replyFooterEnabled = false;
    vi.mocked(getBot).mockReturnValue(bot);
    const sessionReply = vi.fn().mockRejectedValueOnce(new Error('transient')).mockResolvedValue('om_reply');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    ds.activeModel = 'observed-model';
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);
    await vi.advanceTimersByTimeAsync(0);
    // A retry must use the first render policy, even if settings later change.
    bot.config.replyFooterEnabled = true;
    await vi.advanceTimersByTimeAsync(5000);
    expect(sessionReply).toHaveBeenCalledTimes(2);
    for (const call of sessionReply.mock.calls) {
      expect(call[1]).not.toContain('botmux_reply_footer');
      expect(call[1]).not.toContain('observed-model');
      expect(call[1]).not.toContain('"tag":"hr"');
    }
  });

  it('freezes the observed model and effort across final reply retries', async () => {
    const sessionReply = vi.fn().mockRejectedValueOnce(new Error('transient')).mockResolvedValue('om_reply');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    vi.mocked(resolveUsageDisplay).mockReturnValue('off');
    const ds = makeDs();
    ds.activeModel = 'observed-model';
    ds.activeReasoningEffort = 'high';
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);
    await vi.advanceTimersByTimeAsync(0);
    ds.activeModel = 'next-turn-model';
    ds.activeReasoningEffort = 'low';
    await vi.advanceTimersByTimeAsync(5000);
    expect(sessionReply).toHaveBeenCalledTimes(2);
    for (const call of sessionReply.mock.calls) {
      expect(call[1]).toContain('**observed-model** high');
      expect(call[1]).not.toContain('next-turn-model');
    }
  });

  it.each([
    { cliId: 'antigravity', replyModel: 'gemini-4-carbon-high', replyReasoningEffort: undefined },
    { cliId: 'codex', replyModel: 'gpt-6.2-sol', replyReasoningEffort: 'max' },
    { cliId: 'codex', replyModel: 'gpt-6.1-sol', replyReasoningEffort: undefined },
  ] as const)('renders the adopted $cliId reply model $replyModel on initial delivery and retry', async ({ cliId, replyModel, replyReasoningEffort }) => {
    const sessionReply = vi.fn().mockRejectedValueOnce(new Error('transient')).mockResolvedValue('om_reply');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    vi.mocked(resolveUsageDisplay).mockReturnValue('off');
    const ds = makeDs();
    ds.session.cliId = cliId;
    ds.activeModel = 'previous-model';
    if (cliId === 'codex') ds.activeReasoningEffort = 'low';
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js');
    __testOnly_deliverFinalOutput(ds, { ...finalOutputMsg(), replyModel, replyReasoningEffort }, 'tag', 0);
    await vi.advanceTimersByTimeAsync(0);
    expect(ds.activeModel).toBe('previous-model');
    ds.activeModel = 'next-model';
    await vi.advanceTimersByTimeAsync(5000);
    expect(sessionReply).toHaveBeenCalledTimes(2);
    const card = sessionReply.mock.calls[0][1];
    expect(card).toContain(`**${replyModel}**`);
    expect(card).not.toContain('low');
    if (replyReasoningEffort) expect(card).toContain(replyReasoningEffort);
    expect(sessionReply.mock.calls[1][1]).toBe(card);
  });

  it('does not read or render footer usage when this bot is not in footer mode', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    // Default streaming (or off) → the reply-card footer must not carry usage,
    // and the gate must short-circuit before touching the transcript reader.
    vi.mocked(resolveUsageDisplay).mockReturnValue('off');

    const ds = makeDs();
    ds.session.model = 'claude-opus-5-5-high';
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);
    await vi.advanceTimersByTimeAsync(10);

    expect(getSessionUsageSnapshot).not.toHaveBeenCalled();
    const card = sessionReply.mock.calls[0]?.[1] as string;
    expect(card).toContain('[botmux](');
    expect(card).toContain('**claude-opus-5-5-high**');
    expect(card).not.toMatch(/上下文 \d/);
    expect(card).not.toContain('Token');
  });

  it('gives up after 3 attempts and does NOT commit dedup', async () => {
    const sessionReply = vi.fn().mockRejectedValue(new Error('persistent'));
    const closeSession = vi.fn();
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession,
    });

    const ds = makeDs();
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);

    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(5000);
    await vi.advanceTimersByTimeAsync(15000);

    expect(sessionReply).toHaveBeenCalledTimes(3);
    expect(ds.lastBridgeEmittedUuid).toBeUndefined();
    expect(closeSession).not.toHaveBeenCalled();
  });

  it('treats a Lark content-audit rejection as permanent: no retries, visible notice, settled', async () => {
    const auditError = {
      isAxiosError: true,
      name: 'AxiosError',
      message: 'Request failed with status code 400',
      config: { method: 'post', url: 'https://open.feishu.cn/open-apis/im/v1/messages' },
      response: { status: 400, data: { code: 230028, msg: 'contain sensitive data: EMAIL_ADDRESS' } },
    };
    // Primary reply is audit-rejected; the follow-up notice (same reply channel) succeeds.
    const sessionReply = vi
      .fn()
      .mockRejectedValueOnce(auditError)
      .mockResolvedValueOnce('om_notice');
    const closeSession = vi.fn();
    const complete = vi.fn();
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession,
    });

    const ds = makeDs();
    // Use PRODUCTION-LENGTH ids: randomUUID sessionId (36) + om_ turnId (~35).
    // Naive concatenation would build an 80+ char dedupe uuid, which Feishu
    // hard-rejects at 50 — defeating this very notice. The fixture's short ids
    // (sid-final-out/turn-1) hid that in the first iteration.
    ds.session.sessionId = '01234567-89ab-4def-8234-56789abcdef0';
    const productionMsg = { ...finalOutputMsg(), turnId: 'om_x100b63519db838a4b32f' };
    vi.mocked(emitSessionLifecycleHook).mockClear();
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    __testOnly_deliverFinalOutput(ds, productionMsg, 'tag', 0, complete);

    await vi.advanceTimersByTimeAsync(0);
    // Even after the full backoff window elapses, attempts stay at 2:
    // rejected primary + one audit notice, never a same-payload retry.
    await vi.advanceTimersByTimeAsync(5000);
    await vi.advanceTimersByTimeAsync(15000);
    expect(sessionReply).toHaveBeenCalledTimes(2);

    // The second call is the audit-safe notice (plain text), carrying the code
    // and a dedup uuid that respects Feishu's 50-char hard cap — never the
    // rejected answer body.
    const noticeCall = sessionReply.mock.calls[1];
    expect(noticeCall[2]).toBe('text');
    expect(String(noticeCall[1])).toContain('230028');
    expect(String(noticeCall[1])).not.toContain('final answer');
    // Nothing maskable was found, so no resend happened; the notice says so
    // and does not ask the user to redact anything.
    expect(String(noticeCall[1])).toContain('没能自动定位');
    expect(String(noticeCall[1])).not.toMatch(/脱敏|重发/);
    const noticeUuid = noticeCall[5].uuid as string;
    expect(noticeUuid.startsWith('ab_')).toBe(true);
    expect(noticeUuid.length).toBe(50);

    // The turn settles (identical retransmits cannot pass the audit) and the
    // dashboard attention row is lit.
    expect(ds.lastBridgeEmittedUuid).toBe('01234567-89ab-4def-8234-56789abcdef0:uuid-1');
    expect(complete).toHaveBeenCalledWith(true);
    expect(ds.agentAttention).toMatchObject({ kind: 'blocked' });
    // External lifecycle channel must see the block, matching the
    // TOPIC_SEND_BLOCKED branch (operators may route on session.requires_attention).
    expect(emitSessionLifecycleHook).toHaveBeenCalledWith(
      ds,
      'session.requires_attention',
      expect.objectContaining({ reason: 'content_audit_blocked', turnId: productionMsg.turnId }),
    );
    expect(closeSession).not.toHaveBeenCalled();
  });

  describe('content audit auto-redaction (zero-prompt / transcript final)', () => {
    const SECRET_EMAIL = 'alice.liu@example.com';
    const NOREPLY_EMAIL = '12345678+bob@users.noreply.github.com';
    const PHONE = '13812345678';
    const sensitiveMsg = () => ({
      ...finalOutputMsg(),
      turnId: 'om_x100b63519db838a4b32f',
      content: [
        '复审结论：可合。',
        `- tag 作者：\`Alice Liu <${SECRET_EMAIL}>\``,
        `- 提交者：GitHub <${NOREPLY_EMAIL}>`,
        `- 联系电话 ${PHONE}`,
        '- 保持原样：@scope/pkg@1.2.3、bun@1.4.3、HEAD@{1}、42066737e、#2849、7704631496199457811',
      ].join('\n'),
    });
    const auditError = (msg: string) => ({
      isAxiosError: true,
      name: 'AxiosError',
      message: 'Request failed with status code 400',
      config: { method: 'post', url: 'https://open.feishu.cn/open-apis/im/v1/messages' },
      response: { status: 400, data: { code: 230028, msg } },
    });
    const EMAIL_REJECT = 'The messages do NOT pass the audit, ext=contain sensitive data: EMAIL_ADDRESS';

    async function deliver(sessionReply: ReturnType<typeof vi.fn>) {
      const closeSession = vi.fn();
      const complete = vi.fn();
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession });
      const ds = makeDs();
      ds.session.sessionId = '01234567-89ab-4def-8234-56789abcdef0';
      vi.mocked(emitSessionLifecycleHook).mockClear();
      const { logger } = await import('../src/utils/logger.js');
      const logged: string[] = [];
      const spies = (['debug', 'info', 'warn', 'error'] as const).map(level =>
        vi.spyOn(logger, level).mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')); }));
      const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
      __testOnly_deliverFinalOutput(ds, sensitiveMsg(), 'tag', 0, complete);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(5000);
      await vi.advanceTimersByTimeAsync(15000);
      for (const spy of spies) spy.mockRestore();
      return { ds, complete, closeSession, logged };
    }

    function cardText(card: string): string {
      const parsed = JSON.parse(card);
      return (parsed.body.elements as Array<{ content?: string }>).map(element => element.content ?? '').join('\n');
    }

    it('masks the flagged emails on a copy, resends once with the same uuid, and settles as delivered without a notice', async () => {
      const sessionReply = vi.fn()
        .mockRejectedValueOnce(auditError(EMAIL_REJECT))
        .mockResolvedValueOnce('om_redacted');
      const { ds, complete, logged } = await deliver(sessionReply);

      expect(sessionReply).toHaveBeenCalledTimes(2);
      const [first, second] = sessionReply.mock.calls;
      expect(first[2]).toBe('interactive');
      expect(second[2]).toBe('interactive');
      // Same provider uuid: Lark only dedupes successful sends, and a crash
      // replay must land on the same message.
      expect(second[5].uuid).toBe(first[5].uuid);

      const original = JSON.parse(first[1]);
      const resent = JSON.parse(second[1]);
      expect(cardText(first[1])).toContain(SECRET_EMAIL);
      const body = cardText(second[1]);
      expect(body).not.toContain(SECRET_EMAIL);
      expect(body).not.toContain(NOREPLY_EMAIL);
      expect(body).toContain(`${'*'.repeat('alice.liu@'.length)}example.com`);
      // Outside code spans the mask is escaped so markdown keeps it as literal stars.
      expect(body).toContain(`${'\\*'.repeat('12345678+bob@'.length)}users.noreply.github.com`);
      // Only the reported type is masked: the phone stays, and so do the
      // email-like code tokens.
      expect(body).toContain(PHONE);
      expect(body).toContain('@scope/pkg@1.2.3、bun@1.4.3、HEAD@{1}、42066737e、#2849、7704631496199457811');
      expect(body).toContain('部分内容已自动打码');
      // Structure: the same elements plus exactly one note, footer untouched.
      const tags = (card: any) => card.body.elements.map((element: any) => element.element_id ?? element.tag);
      expect(tags(resent).filter((tag: string) => tag !== 'botmux_audit_redacted')).toEqual(tags(original));
      const footer = (card: any) => card.body.elements.find((element: any) => element.element_id === 'botmux_reply_footer');
      expect(footer(resent)).toEqual(footer(original));

      await vi.waitFor(() => expect(complete).toHaveBeenCalledWith(true, 'om_redacted'));
      expect(ds.lastBridgeEmittedUuid).toBe('01234567-89ab-4def-8234-56789abcdef0:uuid-1');
      expect(ds.agentAttention).toBeUndefined();
      expect(emitSessionLifecycleHook).not.toHaveBeenCalledWith(ds, 'session.requires_attention', expect.anything());
      // Logs carry the type, hit count and outcome — never the original text.
      expect(logged.some(line => /auto-redact resent: types=EMAIL_ADDRESS .*hits=email:2 result=delivered/.test(line))).toBe(true);
      expect(logged.join('\n')).not.toContain(SECRET_EMAIL);
      expect(logged.join('\n')).not.toContain(NOREPLY_EMAIL);
    });

    it('falls back to every category when Lark omits the sensitive type', async () => {
      const sessionReply = vi.fn()
        .mockRejectedValueOnce(auditError('The messages do NOT pass the audit'))
        .mockResolvedValueOnce('om_redacted');
      const { complete, logged } = await deliver(sessionReply);

      expect(sessionReply).toHaveBeenCalledTimes(2);
      const body = cardText(sessionReply.mock.calls[1][1]);
      expect(body).not.toContain(SECRET_EMAIL);
      expect(body).not.toContain(PHONE);
      expect(body).toContain('\\*'.repeat(PHONE.length));
      expect(body).toContain('7704631496199457811');
      await vi.waitFor(() => expect(complete).toHaveBeenCalledWith(true, 'om_redacted'));
      expect(logged.some(line => /types=unknown .*hits=email:2,phone:1 result=delivered/.test(line))).toBe(true);
      expect(logged.join('\n')).not.toContain(PHONE);
    });

    it('posts the no-action notice only when the masked resend is rejected too', async () => {
      const sessionReply = vi.fn()
        .mockRejectedValueOnce(auditError(EMAIL_REJECT))
        .mockRejectedValueOnce(auditError(EMAIL_REJECT))
        .mockResolvedValueOnce('om_notice');
      const { ds, complete, logged } = await deliver(sessionReply);

      // original + one masked resend + notice; never a third body attempt.
      expect(sessionReply).toHaveBeenCalledTimes(3);
      const notice = sessionReply.mock.calls[2];
      expect(notice[2]).toBe('text');
      const text = String(notice[1]);
      expect(text).toContain('230028');
      expect(text).toContain('自动打码后仍未通过');
      expect(text).toContain('Web 终端');
      // Model output caused this: the user is not asked to redact or resend.
      expect(text).not.toMatch(/脱敏|重发/);
      expect(text).not.toContain(SECRET_EMAIL);
      expect(complete).toHaveBeenCalledWith(true);
      expect(ds.agentAttention).toMatchObject({ kind: 'blocked' });
      expect(logged.some(line => /auto-redact resent: types=EMAIL_ADDRESS .*result=still_blocked/.test(line))).toBe(true);
      expect(logged.join('\n')).not.toContain(SECRET_EMAIL);
    });
  });

  it('treats an over-length final card (230025) as permanent: rejection notice, settled, no silent give-up', async () => {
    // A long transcript final (e.g. an Antigravity reply read from its
    // untruncated log) can exceed Feishu's message length cap. The same
    // payload can never fit, so retrying only ended in a log-only give-up.
    const tooLong = {
      isAxiosError: true,
      name: 'AxiosError',
      message: 'Request failed with status code 400',
      config: { method: 'post', url: 'https://open.feishu.cn/open-apis/im/v1/messages' },
      response: { status: 400, data: { code: 230025, msg: 'The length of the message content reaches its limit.' } },
    };
    const sessionReply = vi.fn().mockRejectedValueOnce(tooLong).mockResolvedValueOnce('om_notice');
    const closeSession = vi.fn();
    const complete = vi.fn();
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession });

    const ds = makeDs();
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0, complete);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(5000);
    await vi.advanceTimersByTimeAsync(15000);

    expect(sessionReply).toHaveBeenCalledTimes(2);
    const notice = sessionReply.mock.calls[1];
    expect(notice[2]).toBe('text');
    expect(String(notice[1])).toContain('230025');
    expect(String(notice[1])).not.toContain('final answer');
    expect(complete).toHaveBeenCalledWith(true);
    expect(ds.lastBridgeEmittedUuid).toBe('sid-final-out:uuid-1');
    expect(ds.agentAttention).toMatchObject({ kind: 'blocked', reason: 'card content 230025' });
    expect(closeSession).not.toHaveBeenCalled();
  });

  it('MessageWithdrawnError aborts retries, commits dedup, and closes session', async () => {
    const sessionReply = vi.fn().mockRejectedValue(new MessageWithdrawnError('om_root'));
    const closeSession = vi.fn();
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession,
    });

    const ds = makeDs();
    const worker = ds.worker as any;
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);

    await vi.advanceTimersByTimeAsync(0);

    // Single attempt, no further retries
    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(ds.lastBridgeEmittedUuid).toBe(SCOPED_DEDUPE_KEY);
    expect(closeSession).toHaveBeenCalledWith(ds);
    expect(worker.send).not.toHaveBeenCalledWith({ type: 'close' });
    expect(worker.kill).not.toHaveBeenCalled();
  });

  it('preserves an unsettled Codex FIFO owner when the root is withdrawn', async () => {
    const sessionReply = vi.fn().mockRejectedValue(new MessageWithdrawnError('om_root'));
    const closeSession = vi.fn();
    const complete = vi.fn();
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession,
    });
    const ds = makeDs();
    ds.session.codexAppDispatchLedger = [{
      dispatchId: 'dispatch-pending',
      turnId: 'turn-1',
      state: 'prepared',
      content: 'pending answer',
    }];
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0, complete);
    await vi.advanceTimersByTimeAsync(0);

    expect(sessionReply).toHaveBeenCalledOnce();
    expect(closeSession).not.toHaveBeenCalled();
    expect((ds.worker as any).kill).not.toHaveBeenCalled();
    expect(ds.session.codexAppDispatchLedger).toHaveLength(1);
    expect(ds.lastBridgeEmittedUuid).toBeUndefined();
    expect(complete).toHaveBeenCalledWith(false);
  });

  it('aborts pending retry if the session was closed in the meantime', async () => {
    const sessionReply = vi
      .fn()
      .mockRejectedValueOnce(new Error('transient 1'))
      .mockResolvedValueOnce('om_reply');  // would succeed if a 2nd attempt fired
    const closeSession = vi.fn();
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession,
    });

    const ds = makeDs();
    const { __testOnly_deliverFinalOutput } = await import('../src/core/worker-pool.js') as any;
    __testOnly_deliverFinalOutput(ds, finalOutputMsg(), 'tag', 0);

    // Attempt 1 fails
    await vi.advanceTimersByTimeAsync(0);
    expect(sessionReply).toHaveBeenCalledTimes(1);

    // User closes the session before the 5s retry fires
    ds.session.status = 'closed' as any;

    // Backoff fires — must NOT call sessionReply again
    await vi.advanceTimersByTimeAsync(5000);
    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(ds.lastBridgeEmittedUuid).toBeUndefined();
  });

  it('keeps direct IPC restart uncertainty and stable redelivery identity', async () => {
    const output = {
      ...finalOutputMsg(), sessionId: 'sid-final-out', turnId: 'om_main_restart', content: 'Main direct answer', persistAckRequestId: 'main-ack-1',
    };
    const snapshot = outputSnapshot('app_test', output);
    const committed: string[] = [];
    const firstDs = makeDs();
    firstDs.adoptedFrom = undefined;
    initWorkerPool({
      sessionReply: async () => {
        committed.push('om_main_card_committed_before_timeout');
        firstDs.worker = undefined;
        throw { isAxiosError: true, code: 'ETIMEDOUT', message: 'main IPC crash after possible card commit' };
      },
      getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn(),
    });
    __testOnly_setupWorkerHandlers(firstDs, firstDs.worker!);
    (firstDs.worker as any).emit('message', output);
    await vi.waitFor(() => expect(committed).toHaveLength(1));
    await vi.waitFor(() => expect(outputDeliveryJournal(config.session.dataDir, 'app_test').read(snapshot.id)?.state).toBe('blocked'));
    await vi.advanceTimersByTimeAsync(6_000);

    const secondDs = makeDs();
    secondDs.adoptedFrom = undefined;
    const run2Kinds: string[] = [];
    initWorkerPool({
      sessionReply: async (_root: string, _body: string, kind: string) => {
        run2Kinds.push(kind);
        if (kind === 'interactive') throw { response: { status: 400, data: { code: 230099, msg: 'clean rejection after restart' } } };
        committed.push('om_main_forbidden_restart_text');
        return 'om_main_forbidden_restart_text';
      },
      getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn(),
    });
    __testOnly_setupWorkerHandlers(secondDs, secondDs.worker!);
    (secondDs.worker as any).emit('message', { ...output, persistAckRequestId: 'main-ack-2', pendingFinalRedelivery: true });
    await vi.waitFor(() => expect(run2Kinds).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(20_000);
    await vi.waitFor(() => expect(secondDs.worker!.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'final_output_persisted', requestId: 'main-ack-2', ok: false,
    })), { timeout: 30_000 });
    expect(run2Kinds).toHaveLength(3);
    expect(run2Kinds.every(kind => kind === 'interactive')).toBe(true);
    expect(committed).toEqual(['om_main_card_committed_before_timeout']);
    expect(outputDeliveryJournal(config.session.dataDir, 'app_test').read(snapshot.id)?.state).toBe('blocked');
  });

  it('replays a settled direct IPC final across changed ACK metadata without another provider effect', async () => {
    const output = {
      ...finalOutputMsg(), sessionId: 'sid-final-out', turnId: 'om_main_settled_replay', content: 'Settled direct answer', persistAckRequestId: 'main-settled-ack-1',
    };
    const snapshot = outputSnapshot('app_test', output);
    const firstDs = makeDs();
    firstDs.adoptedFrom = undefined;
    const firstReply = vi.fn(async () => 'om_main_settled_answer');
    initWorkerPool({ sessionReply: firstReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    __testOnly_setupWorkerHandlers(firstDs, firstDs.worker!);
    (firstDs.worker as any).emit('message', output);
    await vi.waitFor(() => expect(firstDs.worker!.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'final_output_persisted', requestId: 'main-settled-ack-1', ok: true,
    })));
    expect(outputDeliveryJournal(config.session.dataDir, 'app_test').read(snapshot.id)?.state).toBe('settled');

    const secondDs = makeDs();
    secondDs.adoptedFrom = undefined;
    const secondReply = vi.fn(async () => 'om_forbidden_second_provider_effect');
    initWorkerPool({ sessionReply: secondReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    __testOnly_setupWorkerHandlers(secondDs, secondDs.worker!);
    (secondDs.worker as any).emit('message', { ...output, persistAckRequestId: 'main-settled-ack-2', pendingFinalRedelivery: true });
    await vi.waitFor(() => expect(secondDs.worker!.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'final_output_persisted', requestId: 'main-settled-ack-2', ok: true,
    })));
    expect(secondReply).not.toHaveBeenCalled();
    expect(firstReply).toHaveBeenCalledTimes(1);
    expect(outputDeliveryJournal(config.session.dataDir, 'app_test').read(snapshot.id)?.state).toBe('settled');
  });

  // Lock retries interleave real file I/O and timers. Keep both on the real clock and
  // give the competing send a turn while the provider reply is still held.
  async function expectPendingSend(send: Promise<unknown>) {
    const nextTurn = new Promise<void>(resolve => setImmediate(resolve));
    expect(await Promise.race([send, nextTurn])).toBeUndefined();
  }

  it('serializes a legacy automatic final with a later explicit send', async () => {
    vi.useRealTimers();
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    getBot('app_test').config.replyCardMode = 'legacy';
    const turnId = 'om_legacy_explicit_race';
    const automaticStarted = deferred<void>();
    const automaticReply = deferred<string>();
    const sessionReply = vi.fn(async () => {
      automaticStarted.resolve();
      return automaticReply.promise;
    });
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    __testOnly_setupWorkerHandlers(ds, ds.worker!);
    (ds.worker as any).emit('message', {
      ...finalOutputMsg(), sessionId: 'sid-final-out', turnId, content: 'Legacy automatic answer',
    });
    await automaticStarted.promise;

    const ledger = new TurnSendLedger(config.session.dataDir);
    try {
      let explicitDispatched = false;
      const explicit = ledger.execute(
        { larkAppId: 'app_test', sessionId: ds.session.sessionId, turnId },
        'final', 'Legacy explicit answer',
        async () => { explicitDispatched = true; return 'om_forbidden_legacy_explicit'; },
        { fenced: true, providerUuid: 'brc_legacy_explicit_race', reuseExistingFinal: true },
      );
      await expectPendingSend(explicit);
      expect(explicitDispatched).toBe(false);

      automaticReply.resolve('om_legacy_automatic_final');
      const explicitResult = await explicit;
      expect(explicitResult).toMatchObject({ messageId: 'om_legacy_automatic_final', replayed: true });
      expect(explicitDispatched).toBe(false);
      expect(sessionReply).toHaveBeenCalledTimes(1);
    } finally {
      automaticReply.resolve('om_legacy_automatic_cleanup');
      ledger.close();
    }
  });

  it('serializes an in-flight main IPC text fallback with an explicit ledger retry', async () => {
    vi.useRealTimers();
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    getBot('app_test').config.replyCardMode = 'unified';
    const turnId = 'om_main_explicit_race';
    const explicitText = 'Main explicit authoritative A';
    const { updateTurnReplyCard } = await import('../src/core/turn-reply-card.js');
    await expect(updateTurnReplyCard(ds, turnId, {
      kind: 'final', text: explicitText,
      card: JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: explicitText }] } }),
      source: 'explicit',
    }, async () => { throw { response: { status: 400, data: { code: 230099, msg: 'main explicit rejected' } } }; })).rejects.toBeDefined();

    const committed: string[] = [];
    const textStarted = deferred<void>();
    const textReply = deferred<string>();
    let sentTextBody = '';
    initWorkerPool({
      sessionReply: async (_root: string, body: string, kind: string) => {
        if (kind === 'interactive') throw { response: { status: 400, data: { code: 230099, msg: 'main explicit rejected on replay' } } };
        sentTextBody = body;
        textStarted.resolve();
        const messageId = await textReply.promise;
        committed.push(messageId);
        return messageId;
      },
      getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn(),
    });
    __testOnly_setupWorkerHandlers(ds, ds.worker!);
    (ds.worker as any).emit('message', { ...finalOutputMsg(), sessionId: 'sid-final-out', turnId, content: 'Main automatic bridge B' });
    await textStarted.promise;

    const ledger = new TurnSendLedger(config.session.dataDir);
    let explicitDispatched = false;
    try {
      const explicit = ledger.execute(
        { larkAppId: 'app_test', sessionId: ds.session.sessionId, turnId },
        'final', explicitText,
        async () => {
          explicitDispatched = true;
          committed.push('om_main_explicit_retry_card');
          return 'om_main_explicit_retry_card';
        },
        { fenced: true, providerUuid: 'brc_main_explicit_retry', reuseExistingFinal: true },
      );
      await expectPendingSend(explicit);
      expect(explicitDispatched).toBe(false);
      textReply.resolve('om_main_serialized_text');
      const explicitResult = await explicit;
      expect(explicitResult.messageId).toBe('om_main_explicit_retry_card');
      expect(explicitDispatched).toBe(true);
      expect(committed).toEqual(['om_main_serialized_text', 'om_main_explicit_retry_card']);
      expect(sentTextBody).not.toContain(explicitText);
      expect(sentTextBody).not.toContain('Main automatic bridge B');
    } finally {
      textReply.resolve('om_main_serialized_cleanup');
      ledger.close();
    }
  });
});

describe('Worker hidden schedule retirement', () => {
  const turnId = 'schedule:task-hidden:11111111-2222-3333-4444-555555555555';

  function prepareHiddenRun(
    armedAt = Date.now(), hidden = true, humanFollowUp = false,
    routingAnchor = 'schedule-run:task-hidden:11111111-2222-3333-4444-555555555555',
  ) {
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.session.cliId = 'traex';
    ds.session.deferredScheduleRun = {
      taskId: 'task-hidden', turnId, routingAnchor,
      createdAt: new Date().toISOString(),
    };
    ds.session.rootMessageId = ds.session.deferredScheduleRun.routingAnchor;
    if (!hidden) {
      ds.session.deferredScheduleRun = undefined;
      ds.session.rootMessageId = 'om_root';
      ds.session.cliId = 'claude-code';
    }
    if (humanFollowUp) ds.session.rootMessageId = 'om_materialized';
    ds.currentTurnId = humanFollowUp ? 'om_human' : turnId;
    ds.silentScheduledTurns = new Map([[turnId, armedAt]]);
    ds.lastScreenStatus = 'working';
    const sessionReply = vi.fn(async () => 'om_reply');
    const onDeferredScheduleTurnSettled = vi.fn();
    initWorkerPool({
      sessionReply, onDeferredScheduleTurnSettled,
      getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn(),
    });
    setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
    __testOnly_setupWorkerHandlers(ds, ds.worker as any, { ready: true, failureNotified: false });
    return { ds, sessionReply, onDeferredScheduleTurnSettled };
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    setActiveSessionsRegistry(undefined);
  });

  it.each([true, false])('keeps hidden idle quiet and settles the exact run with event identity=%s', async hasIdentity => {
    const { ds, sessionReply, onDeferredScheduleTurnSettled } = prepareHiddenRun();
    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'ready', status: 'idle',
      ...(hasIdentity ? { turnId } : {}),
    } satisfies Extract<WorkerToDaemon, { type: 'screen_update' }>);
    await Promise.resolve();

    expect.soft(sessionReply).not.toHaveBeenCalled();
    expect.soft(onDeferredScheduleTurnSettled).toHaveBeenCalledExactlyOnceWith(ds, { turnId, source: 'idle' });
    expect(ds.lastScreenStatus).toBe('idle');
    expect(ds.lastScreenContent).toBe('ready');
  });

  it('settles an unattributed hidden idle even when its status was already idle', async () => {
    const { ds, sessionReply, onDeferredScheduleTurnSettled } = prepareHiddenRun();
    ds.lastScreenStatus = 'idle';
    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'ready', status: 'idle',
    } satisfies Extract<WorkerToDaemon, { type: 'screen_update' }>);
    await Promise.resolve();

    expect(sessionReply).not.toHaveBeenCalled();
    expect(onDeferredScheduleTurnSettled).toHaveBeenCalledExactlyOnceWith(ds, { turnId, source: 'idle' });
  });

  it('debounces repeated hidden idle frames but settles again after renewed work', async () => {
    const { ds, sessionReply, onDeferredScheduleTurnSettled } = prepareHiddenRun();
    const idle: Extract<WorkerToDaemon, { type: 'screen_update' }> = {
      type: 'screen_update', content: 'ready', status: 'idle',
    };
    (ds.worker as any).emit('message', idle);
    (ds.worker as any).emit('message', idle);
    await Promise.resolve();
    expect(onDeferredScheduleTurnSettled).toHaveBeenCalledTimes(1);

    (ds.worker as any).emit('message', { ...idle, status: 'working' });
    (ds.worker as any).emit('message', idle);
    await Promise.resolve();
    expect(onDeferredScheduleTurnSettled).toHaveBeenCalledTimes(2);
    expect(onDeferredScheduleTurnSettled).toHaveBeenLastCalledWith(ds, { turnId, source: 'idle' });
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('does not settle a re-fired task-position run on the previous turn\'s unattributed idle', async () => {
    const { ds, sessionReply, onDeferredScheduleTurnSettled } = prepareHiddenRun(
      Date.now(), true, false, 'schedule-task:task-hidden',
    );
    const rerunTurnId = 'schedule:task-hidden:66666666-7777-8888-9999-000000000000';
    ds.session.deferredScheduleRun!.turnId = rerunTurnId;
    ds.deferredScheduleUnconfirmedTurnId = rerunTurnId;
    const idle: Extract<WorkerToDaemon, { type: 'screen_update' }> = {
      type: 'screen_update', content: 'ready', status: 'idle',
    };
    (ds.worker as any).emit('message', idle);
    await Promise.resolve();
    expect(ds.lastScreenStatus).toBe('idle');
    expect(onDeferredScheduleTurnSettled).not.toHaveBeenCalled();

    (ds.worker as any).emit('message', { ...idle, status: 'working', turnId: rerunTurnId });
    (ds.worker as any).emit('message', idle);
    await Promise.resolve();
    expect(onDeferredScheduleTurnSettled).toHaveBeenCalledExactlyOnceWith(ds, { turnId: rerunTurnId, source: 'idle' });
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('does not let an in-flight frame stamped with the previous turn disarm the marker', async () => {
    // The scheduler rewrites run.turnId in the daemon while the worker's periodic
    // sampler may already have queued a screen_update stamped with the OLD turn.
    // That frame matches neither run nor marker: it must neither settle nor clear
    // the marker, or the old turn's later unattributed tail would settle the new
    // turn again.
    const oldTurn = turnId;
    const rerunTurnId = 'schedule:task-hidden:66666666-7777-8888-9999-000000000000';
    const { ds, sessionReply, onDeferredScheduleTurnSettled } = prepareHiddenRun(
      Date.now(), true, false, 'schedule-task:task-hidden',
    );
    ds.session.deferredScheduleRun!.turnId = rerunTurnId;
    ds.deferredScheduleUnconfirmedTurnId = rerunTurnId;
    ds.silentScheduledTurns = new Map([[oldTurn, Date.now()], [rerunTurnId, Date.now()]]);
    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'wrapping up', status: 'idle', turnId: oldTurn,
    });
    await Promise.resolve();
    expect(onDeferredScheduleTurnSettled).not.toHaveBeenCalled();

    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'ready', status: 'idle',
    });
    await Promise.resolve();
    expect(onDeferredScheduleTurnSettled).not.toHaveBeenCalled();
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it.each([true, false])('keeps a still-hidden run quiet after the bounded turn registry expired, identity=%s', async hasIdentity => {
    const { ds, sessionReply } = prepareHiddenRun(Date.now() - 25 * 60 * 60 * 1000);
    (ds.worker as any).emit('message', {
      type: 'user_notify', message: 'retired run notice', ...(hasIdentity ? { turnId } : {}),
    } satisfies Extract<WorkerToDaemon, { type: 'user_notify' }>);
    await Promise.resolve();
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('does not silence an unattributed idle on an ordinary shared session', async () => {
    const { ds, sessionReply, onDeferredScheduleTurnSettled } = prepareHiddenRun(Date.now(), false);
    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'ordinary ready', status: 'idle',
    } satisfies Extract<WorkerToDaemon, { type: 'screen_update' }>);
    await Promise.resolve();

    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(onDeferredScheduleTurnSettled).not.toHaveBeenCalled();
  });

  it('keeps unattributed human follow-up frames visible after topic materialization', async () => {
    const { ds, sessionReply, onDeferredScheduleTurnSettled } = prepareHiddenRun(Date.now(), true, true);
    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'ordinary ready', status: 'idle',
    } satisfies Extract<WorkerToDaemon, { type: 'screen_update' }>);
    await Promise.resolve();

    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(onDeferredScheduleTurnSettled).not.toHaveBeenCalled();
  });

  it('does not assign an explicit other turn to the hidden run', async () => {
    const { ds, sessionReply, onDeferredScheduleTurnSettled } = prepareHiddenRun();
    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'ordinary ready', status: 'idle', turnId: 'om_normal',
    } satisfies Extract<WorkerToDaemon, { type: 'screen_update' }>);
    await Promise.resolve();

    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(onDeferredScheduleTurnSettled).not.toHaveBeenCalled();
  });
});

describe('Worker turn_input_rejected for document-comment turns', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const rejection = {
    type: 'turn_input_rejected',
    turnId: 'reply-b',
    reason: 'cross_principal_requires_owner_confirmation',
    rejectedBeforeAdmission: true,
    activeTurnId: 'reply-a',
    activeCaller: {
      requestUserOpenId: 'ou_a',
      requestUserUnionId: 'on_a',
      requestLarkAppId: 'app_test',
      senderType: 'user',
    },
  } satisfies Extract<WorkerToDaemon, { type: 'turn_input_rejected' }>;

  function setupDocCommentSession() {
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.scope = 'chat';
    ds.chatId = 'doc:doc-token';
    ds.session.scope = 'chat';
    ds.session.chatId = 'doc:doc-token';
    const activeTarget = {
      fileToken: 'doc-token', fileType: 'docx', commentId: 'comment-1', replyToOpenId: 'ou_a',
      replyId: 'reply-a', reactionType: 'Typing', reactionIdentity: 'tenant' as const,
    };
    const rejectedTarget = {
      fileToken: 'doc-token', fileType: 'docx', commentId: 'comment-1', replyToOpenId: 'ou_b',
      replyId: 'reply-b', reactionId: 'reaction-b', reactionType: 'Typing', reactionIdentity: 'tenant' as const,
    };
    ds.docCommentTurns = new Map([['reply-a', activeTarget], ['reply-b', rejectedTarget]]);
    ds.session.docCommentTargets = {
      'reply-a': { ...activeTarget, turnId: 'reply-a' },
      'reply-b': { ...rejectedTarget, turnId: 'reply-b' },
    };
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    return { ds, sessionReply };
  }

  it('answers a comment rejected before admission on its own thread and clears its Typing marker once', async () => {
    const { ds, sessionReply } = setupDocCommentSession();
    // worker 重发同一拒收帧时，评论串里也只能出现一条提示。
    (ds.worker as any).emit('message', rejection);
    (ds.worker as any).emit('message', rejection);
    await vi.waitFor(() => expect(removeCommentReactionMock).toHaveBeenCalled());

    expect(replyToDocCommentMock).toHaveBeenCalledTimes(1);
    expect(replyToDocCommentMock).toHaveBeenCalledWith(
      'app_test', { fileToken: 'doc-token', fileType: 'docx' }, 'comment-1', expect.any(String), 'ou_b',
    );
    expect(removeCommentReactionMock).toHaveBeenCalledTimes(1);
    expect(removeCommentReactionMock).toHaveBeenCalledWith(
      'app_test', { fileToken: 'doc-token', fileType: 'docx' }, 'comment-1', 'reply-b', 'Typing', { identity: 'tenant' },
    );
    expect(addCommentReactionCheckedMock).not.toHaveBeenCalled();
    expect(sessionReply).not.toHaveBeenCalled();
    // 被拒评论的回复落点已消费，仍在执行的那一轮的落点原样保留。
    expect([...(ds.docCommentTurns?.keys() ?? [])]).toEqual(['reply-a']);
    expect(Object.keys(ds.session.docCommentTargets ?? {})).toEqual(['reply-a']);
  });

  it('cancels the rejected Codex App turn from the dispatch ledger before reporting it as not executed', async () => {
    const { ds } = setupDocCommentSession();
    ds.session.codexAppDispatchLedger = [
      { dispatchId: 'dispatch-a', turnId: 'reply-a', state: 'prepared', content: 'a', deliverySink: 'doc_comment' },
      { dispatchId: 'dispatch-b', turnId: 'reply-b', state: 'accepted', content: 'b', deliverySink: 'doc_comment' },
    ];
    (ds.worker as any).emit('message', rejection);
    await vi.waitFor(() => expect(removeCommentReactionMock).toHaveBeenCalled());

    // 不撤掉这条 accepted，下一轮 prepare 会报 dispatch_out_of_order，refork 还会把已告知未执行的输入重放一遍。
    expect(ds.session.codexAppDispatchLedger?.map(entry => entry.dispatchId)).toEqual(['dispatch-a']);
    expect(replyToDocCommentMock).toHaveBeenCalledTimes(1);
    expect([...(ds.docCommentTurns?.keys() ?? [])]).toEqual(['reply-a']);
  });

  it('keeps the old silent path when the Codex App ledger entry of the rejected turn cannot be cancelled', async () => {
    const { ds } = setupDocCommentSession();
    const ledger = [
      { dispatchId: 'dispatch-b', turnId: 'reply-b', state: 'prepared' as const, content: 'b', deliverySink: 'doc_comment' as const },
    ];
    ds.session.codexAppDispatchLedger = ledger;
    (ds.worker as any).emit('message', rejection);
    await new Promise(resolve => setTimeout(resolve, 20));

    expect(ds.session.codexAppDispatchLedger).toEqual(ledger);
    expect(replyToDocCommentMock).not.toHaveBeenCalled();
    expect(removeCommentReactionMock).not.toHaveBeenCalled();
    expect([...(ds.docCommentTurns?.keys() ?? [])]).toEqual(['reply-a', 'reply-b']);
    expect(Object.keys(ds.session.docCommentTargets ?? {})).toEqual(['reply-a', 'reply-b']);
  });

  it('keeps the old silent path when the rejected turn is the pending queued activation', async () => {
    const { ds } = setupDocCommentSession();
    const journalInput = { content: 'b' };
    ds.session.queuedActivationPending = true;
    ds.session.queuedActivationToken = 'activation-b';
    ds.session.queuedActivationTurnId = 'reply-b';
    ds.session.queuedActivationInput = journalInput;
    (ds.worker as any).emit('message', rejection);
    await new Promise(resolve => setTimeout(resolve, 20));

    // 激活日志还在，下次 fork 会重放这条输入，此时告诉用户「未执行」就是错的。
    expect(ds.session.queuedActivationPending).toBe(true);
    expect(ds.session.queuedActivationTurnId).toBe('reply-b');
    expect(ds.session.queuedActivationInput).toBe(journalInput);
    expect(replyToDocCommentMock).not.toHaveBeenCalled();
    expect(removeCommentReactionMock).not.toHaveBeenCalled();
    expect([...(ds.docCommentTurns?.keys() ?? [])]).toEqual(['reply-a', 'reply-b']);
    expect(Object.keys(ds.session.docCommentTargets ?? {})).toEqual(['reply-a', 'reply-b']);
  });
});

describe('Worker turn_terminal routing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('routes a matching terminal receipt independently of final_output', async () => {
    const ds = makeDs();
    const onTurnTerminal = vi.fn(async () => {});
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'),
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
      onTurnTerminal,
    });
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    const terminal: Extract<WorkerToDaemon, { type: 'turn_terminal' }> = {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'delivery-stable-key',
      status: 'completed',
    };
    (ds.worker as any).emit('message', terminal);
    await Promise.resolve();

    expect(onTurnTerminal).toHaveBeenCalledTimes(1);
    expect(onTurnTerminal).toHaveBeenCalledWith(ds, terminal, { workerGeneration: 1 });
  });

  it('captures silent fallback output and keeps the bounded legacy marker after terminal', async () => {
    const ds = makeDs();
    ds.suppressedFinalOutputTurns = new Map([['delivery-stable-key', 1]]);
    const sessionReply = vi.fn(async () => 'om_reply');
    const onTurnTerminal = vi.fn(async () => {});
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
      onTurnTerminal,
    });
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', {
      type: 'final_output',
      sessionId: ds.session.sessionId,
      content: 'analysis that must stay silent',
      lastUuid: 'assistant-uuid',
      turnId: 'delivery-stable-key',
      dispatchAttempt: 1,
    } satisfies Extract<WorkerToDaemon, { type: 'final_output' }>);
    expect(sessionReply).not.toHaveBeenCalled();
    expect(ds.suppressedFinalOutputTurns.has('delivery-stable-key')).toBe(true);

    (ds.worker as any).emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'delivery-stable-key',
      dispatchAttempt: 1,
      status: 'completed',
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await Promise.resolve();

    expect(onTurnTerminal).toHaveBeenCalledTimes(1);
    expect(ds.suppressedFinalOutputTurns.has('delivery-stable-key')).toBe(true);
  });

  it('keeps an overlapping silent schedule exact while a queued normal turn stays loud', async () => {
    const ds = makeDs();
    ds.silentScheduledTurns = new Map([['schedule-turn', Date.now()]]);
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', {
      type: 'ready', port: 4567, token: 'token', turnId: 'schedule-turn',
    } satisfies Extract<WorkerToDaemon, { type: 'ready' }>);
    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'silent progress', status: 'working', turnId: 'schedule-turn',
    } satisfies Extract<WorkerToDaemon, { type: 'screen_update' }>);
    (ds.worker as any).emit('message', {
      type: 'user_notify', message: 'silent warning', turnId: 'schedule-turn',
    } satisfies Extract<WorkerToDaemon, { type: 'user_notify' }>);
    (ds.worker as any).emit('message', {
      type: 'final_output', sessionId: ds.session.sessionId,
      content: 'silent automatic answer', lastUuid: 'silent-uuid', turnId: 'schedule-turn',
    } satisfies Extract<WorkerToDaemon, { type: 'final_output' }>);
    (ds.worker as any).emit('message', {
      type: 'error', message: 'silent startup failure', turnId: 'schedule-turn',
    } satisfies Extract<WorkerToDaemon, { type: 'error' }>);
    await Promise.resolve();
    expect(sessionReply).not.toHaveBeenCalled();

    (ds.worker as any).emit('message', {
      type: 'user_notify', message: 'normal warning', turnId: 'normal-turn',
    } satisfies Extract<WorkerToDaemon, { type: 'user_notify' }>);
    await Promise.resolve();
    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(sessionReply.mock.calls[0][1]).toBe('normal warning');
    expect(sessionReply.mock.calls[0][4]).toBe('normal-turn');

    (ds.worker as any).emit('message', {
      type: 'turn_terminal', sessionId: ds.session.sessionId,
      turnId: 'schedule-turn', status: 'completed',
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await Promise.resolve();
    expect(ds.silentScheduledTurns?.has('schedule-turn')).toBe(true);

    // A trailing event after terminal is still tied to the silent turn.
    (ds.worker as any).emit('message', {
      type: 'user_notify', message: 'late silent warning', turnId: 'schedule-turn',
    } satisfies Extract<WorkerToDaemon, { type: 'user_notify' }>);
    await Promise.resolve();
    expect(sessionReply).toHaveBeenCalledTimes(1);
  });

  it.each(['running', 'completed'] as const)('restores a %s silent recovery before handling trailing output', async (status) => {
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    const logicalTurnId = 'schedule:abcdef12:11111111-2222-3333-4444-555555555555';
    const turnId = 'schedule:abcdef12:22222222-2222-3333-4444-555555555555';
    ds.session.ordinaryTurnRecovery = {
      logicalTurnId, currentTurnId: turnId, continuationsStarted: 1,
      status, silentLogicalTurnIds: [logicalTurnId],
    };
    vi.mocked(getBot).mockReturnValue({
      config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code' },
      resolvedAllowedUsers: [], botOpenId: 'ou_bot', botName: 'TestBot',
    } as any);
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    expect(ds.silentScheduledTurns).toBeUndefined();
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    // A terminal can be persisted before the trailing bridge output arrives.
    (ds.worker as any).emit('message', {
      type: 'final_output', sessionId: ds.session.sessionId, turnId,
      content: 'late silent answer', lastUuid: `silent-restored-${status}`,
    } satisfies Extract<WorkerToDaemon, { type: 'final_output' }>);
    (ds.worker as any).emit('message', {
      type: 'user_notify', message: 'late silent notice', turnId,
    } satisfies Extract<WorkerToDaemon, { type: 'user_notify' }>);
    await Promise.resolve();
    expect(sessionReply).not.toHaveBeenCalled();

    (ds.worker as any).emit('message', {
      type: 'user_notify', message: 'ordinary notice', turnId: 'om_normal_after_restart',
    } satisfies Extract<WorkerToDaemon, { type: 'user_notify' }>);
    await Promise.resolve();
    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(sessionReply.mock.calls[0][1]).toBe('ordinary notice');
  });

  it('keeps an internal receipt private after human interruption while preserving progress and later replies', async () => {
    const ds = makeDs();
    ds.suppressedTriggerFinalTurns = new Map([['trg_background', Date.now()]]);
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    const emit = (msg: WorkerToDaemon) => (ds.worker as any).emit('message', msg);

    emit({ type: 'active_turn_envelope_changed', previousTurnId: 'trg_background', turnId: 'om_human_update' });
    emit({ type: 'active_turn_envelope_changed', previousTurnId: 'om_human_update', turnId: 'om_second_update' });
    const receipt = 'TASK_RESULT {"status":"completed"}';
    emit({ type: 'final_output', sessionId: ds.session.sessionId,
      content: receipt, lastUuid: 'private-receipt', turnId: 'om_second_update' });
    await Promise.resolve();
    expect(sessionReply).not.toHaveBeenCalled();

    emit({ type: 'user_notify', message: 'Background task completed', turnId: 'om_second_update' });
    await Promise.resolve();
    expect(sessionReply).toHaveBeenCalledTimes(1);
    emit({ type: 'final_output', sessionId: ds.session.sessionId,
      content: 'Answer to a later question', lastUuid: 'later-answer', turnId: 'om_later_question' });
    await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledTimes(2));
    expect(sessionReply.mock.calls[1][1]).toContain('Answer to a later question');
    expect(sessionReply.mock.calls.some(call => String(call[1]).includes('TASK_RESULT'))).toBe(false);
  });

  it('drops only the final_output of a suppressed trigger turn while other turns and its aux UI stay loud', async () => {
    const ds = makeDs();
    // A loud connector opted into suppressFinalOutput; trigger-session armed this
    // exact turn id (parallel to silentScheduledTurns but final-only).
    ds.suppressedTriggerFinalTurns = new Map([['trg_alert', Date.now()]]);
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    // The suppressed turn's final_output must be dropped …
    (ds.worker as any).emit('message', {
      type: 'final_output', sessionId: ds.session.sessionId,
      content: 'trigger summary that must not be posted', lastUuid: 'trg-uuid', turnId: 'trg_alert',
    } satisfies Extract<WorkerToDaemon, { type: 'final_output' }>);
    await Promise.resolve();
    expect(sessionReply).not.toHaveBeenCalled();

    // … but its auxiliary UI (user_notify/streaming) is NOT suppressed: unlike
    // schedule-silent, trigger suppression only gates final_output, so the live
    // status/notify channel still reaches the topic.
    (ds.worker as any).emit('message', {
      type: 'user_notify', message: 'trigger warning still shows', turnId: 'trg_alert',
    } satisfies Extract<WorkerToDaemon, { type: 'user_notify' }>);
    await Promise.resolve();
    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(sessionReply.mock.calls[0][1]).toBe('trigger warning still shows');

    // … and an unrelated turn on the same session keeps its final_output loud.
    // Durable IPC admission is completion-based, not a fixed wall-clock bound.
    const otherTurn = {
      type: 'final_output', sessionId: ds.session.sessionId,
      content: 'human turn answer', lastUuid: 'human-uuid', turnId: 'other-turn',
    } satisfies Extract<WorkerToDaemon, { type: 'final_output' }>;
    (ds.worker as any).emit('message', otherTurn);
    await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledTimes(2));
    expect(sessionReply.mock.calls[1][1]).toContain('human turn answer');
    expect(sessionReply.mock.calls[1][4]).toBe('other-turn');
  });

  it.each([
    { silent: false, notice: 'Model service refused this turn', expected: 1 },
    { silent: true, notice: 'Model service refused this turn', expected: 0 },
    { silent: false, notice: undefined, expected: 0 },
  ])('handles suppressed trigger failure diagnostics without leaking partial text: %j', async ({ silent, notice, expected }) => {
    const ds = makeDs();
    ds.suppressedTriggerFinalTurns = new Map([['trg_failed', Date.now()]]);
    if (silent) ds.silentScheduledTurns = new Map([['trg_failed', Date.now()]]);
    const sessionReply = vi.fn(async () => 'om_failure');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    const output: Extract<WorkerToDaemon, { type: 'final_output' }> = {
      type: 'final_output', sessionId: ds.session.sessionId,
      turnId: 'trg_failed', lastUuid: 'failed-uuid',
      content: 'INTERNAL_PARTIAL_RECEIPT\nModel service refused this turn',
      turnFailed: true, turnFailureNotice: notice,
    };
    (ds.worker as any).emit('message', output);
    await new Promise(r => setTimeout(r, 10));
    expect(sessionReply).toHaveBeenCalledTimes(expected);
    if (expected) {
      expect(sessionReply.mock.calls[0][1]).toContain(notice);
      expect(sessionReply.mock.calls[0][1]).not.toContain('INTERNAL_PARTIAL_RECEIPT');
      (ds.worker as any).emit('message', output);
      await new Promise(r => setTimeout(r, 10));
      expect(sessionReply).toHaveBeenCalledTimes(1);
    }
  });

  it('keeps a newer silent retry armed when stale output and terminal arrive first', async () => {
    const ds = makeDs();
    ds.suppressedFinalOutputTurns = new Map([['delivery-stable-key', 2]]);
    const sessionReply = vi.fn(async () => 'om_reply');
    const onTurnTerminal = vi.fn(async () => {});
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
      onTurnTerminal,
    });
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    const emitFinal = (dispatchAttempt: number, content: string) => {
      (ds.worker as any).emit('message', {
        type: 'final_output',
        sessionId: ds.session.sessionId,
        content,
        lastUuid: `assistant-uuid-${dispatchAttempt}`,
        turnId: 'delivery-stable-key',
        dispatchAttempt,
      } satisfies Extract<WorkerToDaemon, { type: 'final_output' }>);
    };
    const emitTerminal = (dispatchAttempt: number) => {
      (ds.worker as any).emit('message', {
        type: 'turn_terminal',
        sessionId: ds.session.sessionId,
        turnId: 'delivery-stable-key',
        dispatchAttempt,
        status: 'completed',
      } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    };

    emitFinal(1, 'stale attempt output must stay silent');
    emitTerminal(1);
    await Promise.resolve();

    expect(sessionReply).not.toHaveBeenCalled();
    expect(onTurnTerminal).toHaveBeenCalledTimes(1);
    expect(ds.suppressedFinalOutputTurns.get('delivery-stable-key')).toBe(2);

    emitFinal(2, 'current attempt output must stay silent');
    emitTerminal(2);
    await Promise.resolve();

    expect(sessionReply).not.toHaveBeenCalled();
    expect(onTurnTerminal).toHaveBeenCalledTimes(2);
    expect(ds.suppressedFinalOutputTurns.get('delivery-stable-key')).toBe(2);
  });

  it('suppresses non-final streaming and diagnostic UI for a listener_thread receiver', async () => {
    const ds = makeDs();
    ds.scope = 'chat';
    ds.session.scope = 'chat';
    ds.session.vcMeetingReceiver = {
      listenerAppId: 'listener-app',
      meetingId: 'meeting-1',
      memberId: 'member-1',
      memberEpoch: 1,
    };
    ds.suppressedFinalOutputTurns = new Map([['delivery-stable-key', 1]]);
    seedReceiverReceipt('listener_thread');
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
      onTurnTerminal: (_ds, terminal) => {
        completeVcMeetingDelivery(config.session.dataDir, {
          listenerAppId: 'listener-app', meetingId: 'meeting-1', memberId: 'member-1', memberEpoch: 1,
          deliveryKey: terminal.turnId,
        }, { workerGeneration: 1, dispatchAttempt: terminal.dispatchAttempt });
      },
    });
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', {
      type: 'ready', port: 4567, token: 'token', turnId: 'delivery-stable-key', dispatchAttempt: 1,
    } satisfies Extract<WorkerToDaemon, { type: 'ready' }>);
    (ds.worker as any).emit('message', {
      type: 'screen_update',
      content: 'meeting transcript on screen',
      status: 'working',
      turnId: 'delivery-stable-key',
      dispatchAttempt: 1,
    } satisfies Extract<WorkerToDaemon, { type: 'screen_update' }>);
    (ds.worker as any).emit('message', {
      type: 'user_notify', message: 'submit failed', turnId: 'delivery-stable-key', dispatchAttempt: 1,
    } satisfies Extract<WorkerToDaemon, { type: 'user_notify' }>);
    await Promise.resolve();
    await Promise.resolve();

    expect(sessionReply).not.toHaveBeenCalled();
    expect(ds.workerPort).toBe(4567);
    expect(ds.lastScreenStatus).toBe('working');

    (ds.worker as any).emit('message', {
      type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'delivery-stable-key',
      dispatchAttempt: 1, status: 'completed',
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await Promise.resolve();
    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'idle after terminal', status: 'idle',
      turnId: 'delivery-stable-key', dispatchAttempt: 1,
    } satisfies Extract<WorkerToDaemon, { type: 'screen_update' }>);
    await Promise.resolve();
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('drops a terminal receipt from a stale or wrongly-bound worker', async () => {
    const ds = makeDs();
    const onTurnTerminal = vi.fn(async () => {});
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'),
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
      onTurnTerminal,
    });
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', {
      type: 'turn_terminal',
      sessionId: 'sid-stale-worker',
      turnId: 'delivery-stable-key',
      status: 'completed',
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await Promise.resolve();

    expect(onTurnTerminal).not.toHaveBeenCalled();
  });

  it('reports the exact worker generation when the process exits', async () => {
    const ds = makeDs();
    const onWorkerExit = vi.fn(async () => {});
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'),
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
      onWorkerExit,
    });
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('exit', 17, 'SIGTERM');
    await Promise.resolve();

    expect(onWorkerExit).toHaveBeenCalledWith(ds, {
      sessionId: ds.session.sessionId,
      workerGeneration: 1,
      currentWorker: true,
      replacementActivationPending: false,
      replacementActivationTurnIds: new Set(),
      code: 17,
      signal: 'SIGTERM',
    });
  });

  it('reports a managed CLI exit even when the Node worker stays alive', async () => {
    const ds = makeDs();
    const onCliExit = vi.fn(async () => {});
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'),
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
      onCliExit,
    });
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', {
      type: 'managed_turn_origin',
      sessionId: ds.session.sessionId,
      capability: 'live-capability',
      turnId: 'om_live',
    } satisfies Extract<WorkerToDaemon, { type: 'managed_turn_origin' }>);
    expect(ds.managedTurnOrigin).toEqual({
      capability: 'live-capability',
      turnId: 'om_live',
    });

    (ds.worker as any).emit('message', {
      type: 'claude_exit', code: 9, signal: 'SIGKILL',
    } satisfies Extract<WorkerToDaemon, { type: 'claude_exit' }>);
    await Promise.resolve();

    expect(onCliExit).toHaveBeenCalledWith(ds, {
      sessionId: ds.session.sessionId,
      workerGeneration: 1,
      code: 9,
      signal: 'SIGKILL',
    });
    expect(ds.managedTurnOrigin).toBeUndefined();
  });

  it('ignores stale-worker CLI exit authority changes after replacement', async () => {
    const ds = makeDs();
    const oldWorker = ds.worker as any;
    const replacementWorker = makeDs().worker as any;
    const onCliExit = vi.fn(async () => {});
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'),
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
      onCliExit,
    });
    __testOnly_setupWorkerHandlers(ds, oldWorker);
    ds.worker = replacementWorker;
    __testOnly_setupWorkerHandlers(ds, replacementWorker);

    replacementWorker.emit('message', {
      type: 'managed_turn_origin',
      sessionId: ds.session.sessionId,
      capability: 'replacement-capability',
      turnId: 'om_replacement',
    } satisfies Extract<WorkerToDaemon, { type: 'managed_turn_origin' }>);

    oldWorker.emit('message', {
      type: 'claude_exit', code: 9, signal: 'SIGKILL',
    } satisfies Extract<WorkerToDaemon, { type: 'claude_exit' }>);
    await Promise.resolve();

    expect(ds.managedTurnOrigin).toEqual({
      capability: 'replacement-capability',
      turnId: 'om_replacement',
    });
    expect(onCliExit).not.toHaveBeenCalled();
  });
});


describe('keyed turn input-commit observation', () => {
  it('records only matching live commit ACKs and leaves write failures unknown', async () => {
    const ds = makeDs();
    ds.workerGeneration = ds.session.workerGeneration = 1;
    ds.idempotentAsyncTurns = new Map([['trg_keyed', {
      ownerLarkAppId: ds.larkAppId, key: 'original-key', kind: 'turn', workerGeneration: 1,
    }]]);
    const record = vi.spyOn(registrationStore, 'recordTurnInputCommit').mockReturnValue(true);
    initWorkerPool({ sessionReply: vi.fn(async () => 'om_reply'), getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const worker = ds.worker as any;
    __testOnly_setupWorkerHandlers(ds, worker, undefined, 1);
    try {
      worker.emit('message', { type: 'turn_input_received', turnId: 'trg_keyed' });
      worker.emit('message', { type: 'turn_input_committed', turnId: 'trg_other' });
      await Promise.resolve();
      expect(record).not.toHaveBeenCalled();
      worker.emit('message', { type: 'turn_input_committed', turnId: 'trg_keyed' });
      await Promise.resolve();
      expect(record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        ownerLarkAppId: ds.larkAppId, sessionId: ds.session.sessionId, triggerId: 'trg_keyed',
        key: 'original-key', workerGeneration: 1, ownerBootId: expect.any(String),
      }));
      record.mockImplementationOnce(() => { throw new Error('disk full'); });
      worker.emit('message', { type: 'turn_input_committed', turnId: 'trg_keyed' });
      await Promise.resolve();
      expect(ds.idempotentAsyncTurns.has('trg_keyed')).toBe(true);
      ds.workerGeneration = ds.session.workerGeneration = 2;
      worker.emit('message', { type: 'turn_input_committed', turnId: 'trg_keyed' });
      await Promise.resolve();
      expect(record).toHaveBeenCalledTimes(2);
      ds.worker = new EventEmitter() as any;
      worker.emit('message', { type: 'turn_input_committed', turnId: 'trg_keyed' });
      await Promise.resolve();
      expect(record).toHaveBeenCalledTimes(2);
    } finally { record.mockRestore(); }
  });
});

it('keeps V2 requester addressing frozen after the current sender changes', async () => {
  vi.useFakeTimers();
  const { __testOnly_deliverFinalOutput: deliver } = await import('../src/core/worker-pool.js');
  const ds = makeDs(); ds.larkAppId = 'cli_test'; ds.session.ownerOpenId = 'ou_newer'; ds.session.quoteTargetSenderOpenId = 'ou_newer';
  const sessionReply = vi.fn(async () => 'om_answer');
  initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
  const message = { ...finalOutputMsg(), sessionId: ds.session.sessionId };
  const journal = new OutputDeliveryJournal(config.session.dataDir, 'cli_test');
  const record = journal.accept(outputSnapshot('cli_test', message), { kind: 'im', context: { target: { mode: 'thread', rootMessageId: 'om_root' }, requesterOpenId: 'ou_original' }, chatId: ds.chatId, chatType: ds.chatType });
  const coordinator = new OutputDeliveryCoordinator(journal);
  const run = coordinator.deliver(record, { owns: () => true, process: (_record, control) => new Promise(resolve => { deliver(ds, message, 'probe', 0, (ok, id) => resolve(ok ? { status: 'delivered', messageId: id } : undefined), control.owns, record.sink.kind === 'im' ? record.sink.context.target : undefined, undefined, undefined, undefined, undefined, control); }), settled: vi.fn(), error: vi.fn() });
  await vi.advanceTimersByTimeAsync(100); await run;
  expect(sessionReply).toHaveBeenCalledOnce(); expect(sessionReply.mock.calls[0][1]).toContain('ou_original'); expect(sessionReply.mock.calls[0][1]).not.toContain('ou_newer');
  journal.close(); vi.useRealTimers();
});

describe('purge-and-continue on the daemon side', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'),
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
  });

  function purgeClickedDs(): DaemonSession & { restoreTurnState: ReturnType<typeof vi.fn> } {
    const ds = makeDs() as DaemonSession & { restoreTurnState: ReturnType<typeof vi.fn> };
    ds.adoptedFrom = undefined;
    ds.session.lastFailedTurn = {
      turnId: 'om_failed', userPrompt: 'p', cliInput: 'i', failedAt: new Date().toISOString(),
      status: 'failed', errorCode: 'provider_image_too_small', retryCount: 0,
    };
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    ds.restoreTurnState = vi.fn(() => {
      ds.lastCliInputTurnId = 'om_failed';
      ds.lastScreenStatus = 'idle';
      ds.streamCardPending = false;
    });
    holdPurgeClickRollback(ds, 'retry-purge', { receipt: markRetryAttempt(ds.session)!, restoreTurnState: ds.restoreTurnState });
    ds.lastCliInputTurnId = 'retry-purge';
    ds.lastScreenStatus = 'working';
    ds.streamCardPending = true;
    return ds;
  }

  it.each([PURGE_IMAGES_NOT_APPLIED, PURGE_CONTINUATION_WITHHELD])('refunds the retry cooldown when the worker rejects the purge continuation (%s)', async (reason) => {
    const ds = purgeClickedDs();
    (ds.worker as any).emit('message', { type: 'turn_input_rejected', turnId: 'retry-purge', reason });
    await vi.waitFor(() => expect(ds.session.lastFailedTurn?.lastRetryAt).toBeUndefined());
    expect(ds.session.lastFailedTurn?.retryCount).toBe(0);
    expect(updateSessionMock).toHaveBeenCalledWith(ds.session);
  });

  it('puts back the pre-click turn state while the rejected continuation is still the latest input', async () => {
    const ds = purgeClickedDs();
    (ds.worker as any).emit('message', { type: 'turn_input_rejected', turnId: 'retry-purge', reason: PURGE_IMAGES_NOT_APPLIED });
    await vi.waitFor(() => expect(ds.restoreTurnState).toHaveBeenCalledTimes(1));
    expect(ds.lastCliInputTurnId).toBe('om_failed');
    expect(ds.streamCardPending).toBe(false);
    expect(ds.idleSinceAt).toEqual(expect.any(Number));
  });

  it('leaves newer input alone but still refunds when the rejection arrives late', async () => {
    const ds = purgeClickedDs();
    ds.lastCliInputTurnId = 'om_newer';
    (ds.worker as any).emit('message', { type: 'turn_input_rejected', turnId: 'retry-purge', reason: PURGE_IMAGES_NOT_APPLIED });
    await vi.waitFor(() => expect(ds.session.lastFailedTurn?.lastRetryAt).toBeUndefined());
    expect(ds.restoreTurnState).not.toHaveBeenCalled();
    expect(ds.lastCliInputTurnId).toBe('om_newer');
    expect(ds.streamCardPending).toBe(true);
  });

  it('keeps the cooldown when some other turn is rejected', async () => {
    const ds = purgeClickedDs();
    const stamped = ds.session.lastFailedTurn?.lastRetryAt;
    (ds.worker as any).emit('message', { type: 'turn_input_rejected', turnId: 'retry-other', reason: PURGE_IMAGES_NOT_APPLIED });
    await new Promise(resolve => setImmediate(resolve));
    expect(ds.session.lastFailedTurn?.lastRetryAt).toBe(stamped);
    expect(ds.session.lastFailedTurn?.retryCount).toBe(1);
    expect(ds.restoreTurnState).not.toHaveBeenCalled();
  });

  it('refuses a purge request behind a queued activation instead of staging a plain continuation', () => {
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.session.queuedActivationPending = true;
    expect(sendWorkerInput(ds, { content: 'continue' }, 'retry-purge', { purgeUndersizedImages: true })).toBe(false);
    expect(ds.session.queuedActivationTail ?? []).toHaveLength(0);
    expect((ds.worker as any).send).not.toHaveBeenCalled();
  });
});

describe('streaming card PATCH failure handling in bridge-final-output-retry client mock (#5192)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    updateMessageMock.mockReset();
    updateMessageMock.mockImplementation(async () => {});
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'),
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
  });

  afterEach(() => {
    setActiveSessionsRegistry(undefined);
  });

  it('handles a rejected streaming card PATCH without throwing a missing MessageUpdateExpiredError export', async () => {
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.streamCardId = 'om_stream_patch';
    ds.currentTurnId = 'om_turn_patch';
    setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
    __testOnly_setupWorkerHandlers(ds, ds.worker as any, { ready: true, failureNotified: false });
    updateMessageMock.mockRejectedValueOnce(new Error('transient patch failure'));

    (ds.worker as any).emit('message', {
      type: 'screen_update',
      content: 'running step 1',
      status: 'working',
      turnId: 'om_turn_patch',
    } satisfies Extract<WorkerToDaemon, { type: 'screen_update' }>);

    await vi.waitFor(() => expect(updateMessageMock).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(ds.cardPatchInFlight).toBe(false));
    expect(ds.streamCardId).toBe('om_stream_patch');
  });

  it('clears ds.streamCardId cleanly when a streaming card PATCH fails with MessageUpdateExpiredError', async () => {
    const ds = makeDs();
    ds.adoptedFrom = undefined;
    ds.streamCardId = 'om_stream_expired';
    ds.currentTurnId = 'om_turn_expired';
    setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
    __testOnly_setupWorkerHandlers(ds, ds.worker as any, { ready: true, failureNotified: false });
    updateMessageMock.mockRejectedValueOnce(new MessageUpdateExpiredError('om_stream_expired'));

    (ds.worker as any).emit('message', {
      type: 'screen_update',
      content: 'running step 2',
      status: 'working',
      turnId: 'om_turn_expired',
    } satisfies Extract<WorkerToDaemon, { type: 'screen_update' }>);

    await vi.waitFor(() => expect(updateMessageMock).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(ds.cardPatchInFlight).toBe(false));
    expect(ds.streamCardId).toBeUndefined();
  });
});
