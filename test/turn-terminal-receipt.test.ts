import { recoverEmptyImReply } from '../src/services/im-delivery-recovery.js';
/**
 * Lifecycle coverage for the independent bottom-of-thread terminal strip.
 * These tests drive the real worker IPC handler so the receipt cannot regress
 * into a prompt convention that depends on the model emitting visible output.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const botConfig: Record<string, unknown> = {
  larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'traex',
};

vi.mock('../src/im/lark/client.js', () => ({
  updateMessage: vi.fn(async () => {}),
  resolveCardKitId: vi.fn(async () => 'card_answer'),
  patchCardStreamElement: vi.fn(async () => {}),
  insertCardElements: vi.fn(async () => {}),
  replaceCardElement: vi.fn(async () => {}),
  deleteCardElement: vi.fn(async () => {}),
  getMessageDetail: vi.fn(async () => ({
    items: [{ chat_id: 'oc_chat', msg_type: 'interactive', body: {
      content: JSON.stringify({ schema: '2.0', body: { elements: [
        { tag: 'markdown', content: '- item**Next heading**' },
        { tag: 'markdown', element_id: 'botmux_reply_footer', content: 'brand' },
      ] } }),
    } }],
  })),
  addReaction: vi.fn(async () => 'reaction_id'),
  removeReaction: vi.fn(async () => {}),
  sendUserMessage: vi.fn(async () => {}),
  deleteMessage: vi.fn(async () => {}),
  getChatInfo: vi.fn(),
  MessageWithdrawnError: class MessageWithdrawnError extends Error {
    constructor(id: string) { super(`withdrawn: ${id}`); this.name = 'MessageWithdrawnError'; }
  },
}));

vi.mock('../src/im/lark/card-builder.js', () => ({
  buildStreamingCard: vi.fn(() => '{}'),
  buildSessionCard: vi.fn(() => '{}'),
  buildTuiPromptCard: vi.fn(() => '{}'),
  buildTuiPromptResolvedCard: vi.fn(() => '{}'),
  buildTurnFailedCard: vi.fn(() => JSON.stringify({ failure: true })),
  buildTurnTerminalReceiptCard: vi.fn((kind: string) => JSON.stringify({ kind })),
  buildTurnTerminalFooterPatch: vi.fn((card: string, kind: string) => {
    const footer = JSON.parse(card).body?.elements?.find((e: any) => e.element_id === 'botmux_reply_footer');
    if (!footer) return undefined;
    const receipt = ` terminal:${kind}`;
    return footer.content.endsWith(receipt)
      ? { content: footer.content, alreadyApplied: true }
      : { content: `${footer.content}${receipt}`, alreadyApplied: false };
  }),
  getCliDisplayName: vi.fn(() => 'TraeX'),
}));

vi.mock('../src/bot-registry.js', () => ({ normalizeCostDisplay: () => 'off', resolveCostDisplay: () => 'off', DEFAULT_COST_DISPLAY: 'off',
  getBot: vi.fn(() => ({
    config: botConfig,
    resolvedAllowedUsers: ['ou_recovery_actor'],
    resolvedBlockedUsers: [],
    botOpenId: 'ou_bot',
    botName: 'TestBot',
  })),
  getAllBots: vi.fn(() => []),
  getOwnerOpenId: vi.fn(() => undefined),
  getBotClient: vi.fn(),
  getBotBrand: vi.fn(() => undefined),
  resolveBrandLabel: vi.fn(() => undefined),
  resolveReplyDelivery: vi.fn(() => botConfig.replyDelivery),
  normalizeUsageDisplay: vi.fn(() => 'footer'),
  resolveUsageDisplay: vi.fn(() => 'footer'),
  resolveShowUsageQuota: vi.fn(() => false),
}));

// Fresh per run, not a fixed path: a reply-card record left by an earlier run
// already carries a messageId, so the unified case would PATCH locally where a
// fresh CI runner POSTs — and that late POST is what this file must wait for.
const dataDir = mkdtempSync(join(tmpdir(), 'botmux-terminal-receipt-'));

vi.mock('../src/config.js', () => ({
  config: {
    web: { externalHost: 'localhost' },
    session: { get dataDir() { return dataDir; } },
    daemon: { backendType: 'pty', cliId: 'traex' },
  },
}));

vi.mock('../src/services/session-store.js', () => ({
  getSession: vi.fn(() => undefined),
  registerSessionBridgeSendMarkerCleanupFence: vi.fn(),
  cleanupSessionBridgeSendMarkers: vi.fn(),
  cleanupSessionBridgeSendMarkersNow: vi.fn(),
  closeSession: vi.fn(),
  updateSession: vi.fn(),
  createSession: vi.fn(),
  updateSessionPid: vi.fn(),
}));

vi.mock('@larksuiteoapi/node-sdk', () => ({
  Client: class { constructor() {} },
  WSClient: class { start() {} },
  EventDispatcher: class { register() {} },
  LoggerLevel: { info: 2 },
}));

import {
  initWorkerPool,
  __testOnly_setupWorkerHandlers,
  __testOnly_resetOrdinaryImDeliveries,
  __testOnly_setSuspendBackingVerifier,
  recordTurnExplicitMention,
  ensureOrdinaryTurnRecoveryAttached,
  setActiveSessionsRegistry,
} from '../src/core/worker-pool.js';
import { beginOrdinaryTurnRecovery, disposeOrdinaryTurnRecovery } from '../src/services/ordinary-turn-recovery.js';
import { beginFinalOutputDelivery, waitForFinalOutputDeliveryDrain } from '../src/core/final-output-delivery-drain.js';
import { pruneReplyTargets, REPLY_TARGETS_MAX } from '../src/core/reply-target.js';
import { armSilentScheduledTurn } from '../src/core/silent-schedule-turns.js';
import { buildTurnFailedCard, buildTurnTerminalFooterPatch, buildTurnTerminalReceiptCard } from '../src/im/lark/card-builder.js';
import { addReaction, getMessageDetail, removeReaction, updateMessage, resolveCardKitId, patchCardStreamElement, insertCardElements, replaceCardElement } from '../src/im/lark/client.js';
import { nextStepIdle, noteNextStepTurnStarted } from '../src/core/next-step-suggestion.js';
import { nextStepIo } from '../src/core/next-step-io.js';
import { recapIdle } from '../src/core/turn-recap-state.js';
import { notifyAwaySummaryFocusRevoked } from '../src/services/away-summary-focus-revocation.js';
import { claudeAwaySummaryText } from '../src/services/turn-recap.js';
import { outputDeliveryJournal } from '../src/services/output-delivery-journal.js';
import { TurnSendLedger } from '../src/services/turn-send-ledger.js';
import { loadWorkerPoolFunction } from './helpers/worker-pool-function-harness.js';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DaemonSession } from '../src/core/types.js';
import type { WorkerToDaemon } from '../src/types.js';

vi.mock('../src/services/im-delivery-recovery-evidence.js', () => ({ readImDeliveryRecoveryOrigin: vi.fn(), readImDeliveryRecoveryEvidence: vi.fn() }));
vi.mock('../src/services/im-delivery-recovery-summary.js', () => ({ generateDeliveryRecoverySummary: vi.fn() }));
import { readImDeliveryRecoveryOrigin, readImDeliveryRecoveryEvidence } from '../src/services/im-delivery-recovery-evidence.js';
import { generateDeliveryRecoverySummary } from '../src/services/im-delivery-recovery-summary.js';
import { existingImDeliveryOutput } from '../src/services/im-delivery-recovery.js';
import { t } from '../src/i18n/index.js';
import { normalizeFeedbackPolicy } from '../src/services/feedback-policy.js';
import { getSkillFeedbackStore } from '../src/services/skill-feedback-store.js';
import { outputSnapshot } from '../src/services/universal-output-handoff.js';
import { controllerForSession } from '../src/core/session-controller.js';
import { dashboardEventBus } from '../src/core/dashboard-events.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import { getSession } from '../src/services/session-store.js';
import { noteHumanTurnBlockResolved } from '../src/core/turn-outcome.js';
const readOrigin = vi.mocked(readImDeliveryRecoveryOrigin);
const readEvidence = vi.mocked(readImDeliveryRecoveryEvidence);
const selectSummary = vi.mocked(generateDeliveryRecoverySummary);
const persistTerminal = vi.fn();

const sessions: DaemonSession[] = [];
let terminalPersistGate: Promise<void> | undefined;

// A real sample (test/fixtures/turn-recap/README.md): an away summary Claude
// Code wrote into its transcript.
const recapFixture = (name: string) => readFileSync(resolve('test/fixtures/turn-recap', name), 'utf8').trim().split('\n')
  .map(line => JSON.parse(line));
const AWAY_SUMMARY = claudeAwaySummaryText(recapFixture('claude-away-summary.jsonl')[1])!;

function makeDs(): DaemonSession {
  const fakeWorker = new EventEmitter() as any;
  fakeWorker.killed = false;
  fakeWorker.send = vi.fn();
  fakeWorker.kill = vi.fn();
  fakeWorker.pid = 99999;
  fakeWorker.stdout = new EventEmitter();
  fakeWorker.stderr = new EventEmitter();
  const ds = {
    session: {
      sessionId: 'sid-terminal-receipt',
      rootMessageId: 'om_root',
      chatId: 'oc_chat',
      title: 'fixture',
      status: 'active' as any,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      pid: null,
      chatType: 'group',
      cliId: 'traex',
    },
    worker: fakeWorker,
    workerPort: 0,
    workerToken: 'tok',
    larkAppId: 'app_test',
    chatId: 'oc_chat',
    chatType: 'group',
    scope: 'thread',
    spawnedAt: Date.now(),
    cliVersion: '1',
    lastMessageAt: Date.now(),
    hasHistory: false,
  } as any;
  sessions.push(ds);
  return ds;
}

/** Invoke the real worker IPC handler exactly as EventEmitter#emit does —
 * synchronously, back to back, in listener order — but keep each async
 * listener's promise, so a test waits for the handler instead of a guessed delay. */
function deliver(ds: DaemonSession, ...msgs: WorkerToDaemon[]): Promise<void> {
  const worker = ds.worker as unknown as EventEmitter;
  return Promise.all(msgs.flatMap(msg =>
    worker.listeners('message').map(listener => listener.call(worker, msg)),
  )).then(() => undefined);
}

/** Wait until every deferred receipt pipeline the handler fenced (strip
 * retries, the interim re-decision) has finished. After the handler has
 * returned, a strip that was going to be posted has been posted by now.
 * Only work registered through beginFinalOutputDelivery is covered: the
 * unified reply-card publication runs outside that fence, so its test waits
 * for the POST itself — any new unfenced background write needs the same. */
async function settle(ds: DaemonSession): Promise<void> {
  expect(await waitForFinalOutputDeliveryDrain(ds, Date.now() + 10_000)).toBe(true);
}

function bindLarkTurn(ds: DaemonSession, turnId: string, root = 'om_exact_root'): void {
  ds.session.turnReplyContexts = {
    ...(ds.session.turnReplyContexts ?? {}),
    [turnId]: { target: { mode: 'thread', rootMessageId: root } },
  };
  ds.currentTurnId = turnId;
}

function bindMention(ds: DaemonSession, turnId: string, requesterIsBot: boolean): void {
  bindLarkTurn(ds, turnId);
  ds.session.turnReplyContexts![turnId].requesterIsBot = requesterIsBot;
  recordTurnExplicitMention(ds, turnId, true);
}

function terminalMsg(
  turnId: string,
  extra: Partial<Extract<WorkerToDaemon, { type: 'turn_terminal' }>> = {},
): Extract<WorkerToDaemon, { type: 'turn_terminal' }> {
  return {
    type: 'turn_terminal',
    sessionId: 'sid-terminal-receipt',
    turnId,
    status: 'completed',
    ...extra,
  };
}

const sessionReplyMock = vi.fn(async () => 'om_terminal_receipt');

describe('independent turn terminal receipt', () => {
  beforeEach(() => {
    __testOnly_resetOrdinaryImDeliveries();
    rmSync(dataDir, { recursive: true, force: true });
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    terminalPersistGate = undefined;
    readOrigin.mockReset();
    readEvidence.mockReset();
    selectSummary.mockReset();
    persistTerminal.mockClear();
    for (const key of Object.keys(botConfig)) delete botConfig[key];
    Object.assign(botConfig, {
      // The receipt strip is the send-delivery UI contract; traex / claude-code /
      // codex otherwise default to transcript, which keeps its own receipt-free
      // contract (covered by the 'transcript delivery' cases below).
      larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'traex', replyDelivery: 'send',
    });
    sessionReplyMock.mockReset();
    sessionReplyMock.mockResolvedValue('om_terminal_receipt' as any);
    (buildTurnFailedCard as any).mockClear();
    (buildTurnTerminalReceiptCard as any).mockClear();
    initWorkerPool({
      sessionReply: sessionReplyMock,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
      onTurnTerminal: (...args: unknown[]) => { persistTerminal(...args); return terminalPersistGate; },
    } as any);
  });

  afterEach(async () => {
    // A fenced delivery still running here would land in the next test, after
    // its mockReset, and be counted against that test's assertions.
    await Promise.all(sessions.splice(0).map(settle));
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  afterAll(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('posts one completed strip for an ordinary Lark turn', async () => {
    const ds = makeDs();
    bindLarkTurn(ds, 'om_turn_done');
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', terminalMsg('om_turn_done'));

    await vi.waitFor(() => expect(sessionReplyMock).toHaveBeenCalledTimes(1));
    expect(buildTurnTerminalReceiptCard).toHaveBeenCalledWith('completed', expect.anything());
    const call = sessionReplyMock.mock.calls[0] as any[];
    expect(call[2]).toBe('interactive');
    expect(call[4]).toBe('om_turn_done');
    expect(call[5]?.replyTarget).toEqual({ mode: 'thread', rootMessageId: 'om_exact_root' });
    expect(call[5]?.uuid).toMatch(/^tr_[0-9a-f]{47}$/);
  });

  it.each([
    ['empty_answer', 'progress'],
    ['nothing_to_send', 'older-attempt'],
    ['nothing_to_send', 'exact-final'],
  ] as const)('settles a required %s only with the exact final receipt (%s)', async (outputDisposition, prior) => {
    const ds = makeDs();
    const turnId = `om_required_${prior}`;
    bindLarkTurn(ds, turnId, 'om_newer_route');
    const appId = ds.larkAppId;
    const sessionId = ds.session.sessionId;
    ds.initConfig = { finalOutputHandoff: { version: 2, token: 'trial', frozenImOnly: true } } as DaemonSession['initConfig'];
    const target = { mode: 'thread', rootMessageId: 'om_original_topic' } as const;
    outputDeliveryJournal(dataDir, appId).rememberSink(sessionId, turnId,
      { kind: 'im', context: { target }, chatId: ds.chatId, chatType: ds.chatType, answerRequired: true });
    const ledger = new TurnSendLedger(dataDir);
    await ledger.execute({ larkAppId: appId, sessionId, turnId, dispatchAttempt: prior === 'older-attempt' ? 1 : 2 },
      prior === 'progress' ? 'progress' : 'final', prior, async () => 'om_already_visible');
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    const terminal = terminalMsg(turnId, { dispatchAttempt: 2, outputDisposition });

    await deliver(ds, terminal, terminal);
    await settle(ds);

    expect(buildTurnTerminalReceiptCard).not.toHaveBeenCalled();
    if (prior === 'exact-final') {
      expect(sessionReplyMock).not.toHaveBeenCalled();
    } else {
      expect(sessionReplyMock).toHaveBeenCalledExactlyOnceWith(expect.anything(),
        expect.stringMatching(/未生成可交付答复|without an answer to deliver/), 'text', appId, turnId,
        expect.objectContaining({ replyTarget: target, sourceSessionId: sessionId }));
    }
  });

  it('still posts the required-reply-missing warning when silentTurnReceipt is off', async () => {
    // The opt-out gates only the deliberate-silence receipt (!requiresReply).
    // The missing-answer warning is an error signal and must bypass the flag.
    const ds = makeDs();
    const turnId = 'om_required_receipt_optout';
    bindLarkTurn(ds, turnId, 'om_newer_route');
    const appId = ds.larkAppId;
    const sessionId = ds.session.sessionId;
    ds.initConfig = { finalOutputHandoff: { version: 2, token: 'trial', frozenImOnly: true } } as DaemonSession['initConfig'];
    const target = { mode: 'thread', rootMessageId: 'om_original_topic' } as const;
    outputDeliveryJournal(dataDir, appId).rememberSink(sessionId, turnId,
      { kind: 'im', context: { target }, chatId: ds.chatId, chatType: ds.chatType, answerRequired: true });
    const ledger = new TurnSendLedger(dataDir);
    await ledger.execute({ larkAppId: appId, sessionId, turnId, dispatchAttempt: 2 },
      'progress', 'progress', async () => 'om_already_visible');
    botConfig.silentTurnReceipt = false;
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    const terminal = terminalMsg(turnId, { dispatchAttempt: 2, outputDisposition: 'nothing_to_send' });

    await deliver(ds, terminal);
    await settle(ds);

    expect(sessionReplyMock).toHaveBeenCalledExactlyOnceWith(expect.anything(),
      expect.stringMatching(/未生成可交付答复|without an answer to deliver/), 'text', appId, turnId,
      expect.objectContaining({ replyTarget: target, sourceSessionId: sessionId }));
  });

  it('keeps the required-reply warning at the write boundary when opt-out flips false mid-flight', async () => {
    const ds = makeDs();
    const turnId = 'om_required_receipt_boundary';
    bindLarkTurn(ds, turnId, 'om_newer_route');
    const appId = ds.larkAppId;
    const sessionId = ds.session.sessionId;
    ds.initConfig = { finalOutputHandoff: { version: 2, token: 'trial', frozenImOnly: true } } as DaemonSession['initConfig'];
    const target = { mode: 'thread', rootMessageId: 'om_original_topic' } as const;
    outputDeliveryJournal(dataDir, appId).rememberSink(sessionId, turnId,
      { kind: 'im', context: { target }, chatId: ds.chatId, chatType: ds.chatType, answerRequired: true });
    const ledger = new TurnSendLedger(dataDir);
    await ledger.execute({ larkAppId: appId, sessionId, turnId, dispatchAttempt: 2 },
      'progress', 'progress', async () => 'om_already_visible');
    // Default on; flip only after the warning route has started, inside the
    // simulated transport beforeWrite hook.
    let sent = 0;
    sessionReplyMock.mockImplementation(async (...args: any[]) => {
      const opts = args[5] as { beforeWrite?: () => void } | undefined;
      botConfig.silentTurnReceipt = false;
      opts?.beforeWrite?.(); // must stay allowed for requiresReply
      sent += 1; // only reached if the write boundary accepts the send
      return 'om_warning';
    });
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    const terminal = terminalMsg(turnId, { dispatchAttempt: 2, outputDisposition: 'nothing_to_send' });

    await deliver(ds, terminal);
    await settle(ds);

    // The mock is entered even when beforeWrite suppresses the write, so the
    // post-boundary send count is the positive control that the warning landed.
    expect(sent).toBe(1);
    expect(sessionReplyMock).toHaveBeenCalledExactlyOnceWith(expect.anything(),
      expect.stringMatching(/未生成可交付答复|without an answer to deliver/), 'text', appId, turnId,
      expect.objectContaining({ replyTarget: target, sourceSessionId: sessionId }));
  });

  describe('Codex empty final on the original IM topic', () => {
    const original = { mode: 'thread', rootMessageId: 'om_original_incident' } as const;
    const participant = 'ou_recovery_actor';
    let finished: Record<string, unknown>[];
    let unsubscribe: () => void;
    beforeEach(() => {
      finished = [];
      unsubscribe = dashboardEventBus.subscribe(event => {
        if (event.type === 'turn.finished') finished.push(event.body as Record<string, unknown>);
      });
    });
    afterEach(() => unsubscribe());

    function incident(suffix: string, enabled = true, scoped = false) {
      Object.assign(botConfig, { cliId: 'codex', ...(enabled ? { imEmptyReplyRecovery: true } : {}) });
      const ds = makeDs();
      ds.session.cliId = 'codex';
      const turnId = 'om_recovery_' + suffix;
      if (scoped) ds.session.sessionId = 'scoped-' + suffix;
      bindLarkTurn(ds, turnId, 'om_unrelated_later_topic');
      ds.lastCliInputTurnId = turnId;
      ds.initConfig = { finalOutputHandoff: { version: 2, token: 'trial', frozenImOnly: true } } as DaemonSession['initConfig'];
      if (scoped) ds.initConfig!.sessionContract = controllerForSession(ds, true)!.bindWorker(1);
      const key = { larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId };
      outputDeliveryJournal(dataDir, ds.larkAppId).rememberSink(key.sessionId, turnId, {
        kind: 'im', chatId: ds.chatId, chatType: ds.chatType, answerRequired: true,
        ...(enabled ? { recoverEmptyReply: true } : {}),
        context: { target: original, requesterOpenId: participant, requesterIsBot: false, sourceMessageId: turnId },
      });
      readOrigin.mockReturnValue({ sourceMessageId: turnId, senderOpenId: participant,
        placement: { kind: 'thread', rootMessageId: original.rootMessageId } });
      readEvidence.mockResolvedValue({
        sourceMessageId: turnId, senderOpenId: participant,
        placement: { kind: 'thread', rootMessageId: original.rootMessageId },
        summaryInput: { sourceTurnId: turnId, userTask: '应怎样修复？', approvedFacts: [
          { kind: 'public_progress', sourceTurnId: turnId, text: '已核对日志。' },
        ] },
      });
      __testOnly_setupWorkerHandlers(ds, ds.worker as any);
      // An initial attempt can finish with no deliverable text or background work.
      const terminal = terminalMsg(turnId, { sessionId: ds.session.sessionId, outputDisposition: 'empty_answer' });
      return { ds, key, terminal, ledger: new TurnSendLedger(dataDir) };
    }

    it('claims synthesis once across sequential replay and reopening the durable journal', async () => {
      const { ds, key } = incident('claim_reopen');
      selectSummary.mockResolvedValue({ kind: 'blocked', reason: 'no_evidence' });
      let journal = outputDeliveryJournal(dataDir, ds.larkAppId);
      const publishFinal = vi.fn(async () => {});
      const run = () => recoverEmptyImReply({ dataDir, key, journal, botOpenId: 'ou_bot',
        assertCurrent() {}, publishFinal,
        sink: { kind: 'im', chatId: ds.chatId, chatType: ds.chatType, answerRequired: true, recoverEmptyReply: true,
          context: { target: original, requesterOpenId: participant, requesterIsBot: false, sourceMessageId: key.turnId } } });
      expect(await run()).toEqual({ kind: 'unavailable' });
      expect(readEvidence).toHaveBeenCalledTimes(1);
      expect(selectSummary).toHaveBeenCalledTimes(1);
      expect(await run()).toEqual({ kind: 'unavailable' });
      journal.close();
      journal = outputDeliveryJournal(dataDir, ds.larkAppId);
      expect(await run()).toEqual({ kind: 'unavailable' });
      expect(readEvidence).toHaveBeenCalledTimes(1);
      expect(selectSummary).toHaveBeenCalledTimes(1);
      expect(publishFinal).not.toHaveBeenCalled();
    });

    it.each(['config', 'profile', 'tilde', 'instance', 'legacy'] as const)(
      'passes the frozen %s home through the real empty-reply recovery IPC path', async kind => {
        const { ds, terminal } = incident('frozen_home_' + kind);
        Object.assign(botConfig, { cliConfigDir: '/new-bot-home' });
        const frozen = join(dataDir, 'old session home');
        const selected = kind === 'tilde' ? '~/old-session-home' : frozen;
        if (kind === 'profile') ds.session.codexProfileHome = selected;
        else ds.session.cliConfigDir = selected;
        if (kind === 'instance') ds.session.cliInstanceBinding = {
          version: 1, source: 'pool', instanceId: 'a', cliId: 'codex',
          codexHome: join(dataDir, 'bound-home'), authMode: 'isolated',
        };
        if (kind === 'legacy') ds.session.cliInstanceBinding = {
          version: 1, source: 'legacy', instanceId: null, cliId: 'codex',
          codexHome: join(dataDir, 'stale-bound-home'), authMode: 'global',
        };
        selectSummary.mockResolvedValue({ kind: 'blocked', reason: 'no_evidence' });
        await deliver(ds, terminal);
        await settle(ds);
        // Explicit pool/default/goal bindings stay authoritative; a legacy
        // migration binding yields to the session's real frozen directory.
        const expected = kind === 'instance' ? ds.session.cliInstanceBinding!.codexHome
          : kind === 'tilde' ? join((await import('node:os')).homedir(), 'old-session-home')
          : frozen;
        expect(readEvidence).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          codexHome: expected,
        }), readOrigin.mock.results[0].value);
      });

    it('keeps native completion but records failed delivery for a partial recovery, once on the frozen topic', async () => {
      const { ds, key, terminal, ledger } = incident('partial');
      const text = '本轮没有生成完整答复。已核对日志。';
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      selectSummary.mockImplementationOnce(async () => {
        await gate;
        return { kind: 'partial', text, reason: 'insufficient_evidence' };
      });
      const pending = deliver(ds, terminal, terminal);
      await vi.waitFor(() => expect(selectSummary).toHaveBeenCalledOnce());
      release();
      await pending;
      await settle(ds);
      expect(readEvidence).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        sourceMessageId: key.turnId, expectedSenderOpenId: participant, chatId: ds.chatId,
      }), readOrigin.mock.results[0].value);
      expect(sessionReplyMock).toHaveBeenCalledExactlyOnceWith(expect.anything(), text, 'text', ds.larkAppId,
        key.turnId, expect.objectContaining({ replyTarget: original, sourceSessionId: key.sessionId }));
      expect(persistTerminal).toHaveBeenCalledWith(ds, expect.objectContaining({ status: 'completed' }),
        expect.objectContaining({ deliveryStatus: 'failed' }));
      expect(ledger.readFinalForAttempt(key)).toBeUndefined();
      expect(finished).toMatchObject([{ turnId: key.turnId, terminalStatus: 'failed', status: 'error' }]);
      expect(buildTurnTerminalReceiptCard).not.toHaveBeenCalled();
    });

    it('publishes a verified result only once across concurrent IPC and later replay', async () => {
      const { ds, key, terminal, ledger } = incident('verified');
      const text = '本轮已核验的结果正文。';
      const platformMessageId = 'om_recovered_card';
      sessionReplyMock.mockResolvedValue(platformMessageId);
      ds.feedbackPolicy = normalizeFeedbackPolicy({ enabled: true, audience: 'everyone' });
      selectSummary.mockResolvedValue({ kind: 'recovered', text });
      await deliver(ds, terminal, terminal);
      await settle(ds);
      await deliver(ds, terminal);
      await settle(ds);
      expect(readEvidence).toHaveBeenCalledOnce();
      expect(selectSummary).toHaveBeenCalledOnce();
      expect(sessionReplyMock).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.stringContaining(text), 'interactive', ds.larkAppId,
        key.turnId, expect.objectContaining({ replyTarget: original, uuid: expect.stringMatching(/^bf_/) }));
      const journal = outputDeliveryJournal(dataDir, ds.larkAppId);
      expect(journal.forTurn(key.sessionId, key.turnId)).toMatchObject([
        { state: 'settled', sink: { kind: 'im', context: { target: original } }, output: { content: text },
          receipt: { status: 'delivered', messageId: platformMessageId } },
      ]);
      expect(ledger.readFinalForAttempt(key)?.messageId).toBe(platformMessageId);
      expect(ds.turnTerminalCarriers?.get(key.turnId)).toMatchObject({ messageId: platformMessageId, responseKind: 'final' });
      const feedback = await getSkillFeedbackStore(dataDir);
      const row = await feedback.findDeliveryByPlatformMessage('lark', ds.larkAppId, platformMessageId);
      expect(row).toMatchObject({ sessionId: key.sessionId, turnId: key.turnId, cliId: 'codex',
        status: 'delivered', cardMode: 'feedback', policy: { enabled: true }, platformMessageId });
      expect(row?.baseCard).toMatchObject({ schema: '2.0' });
      expect(finished).toMatchObject([{ turnId: key.turnId, terminalStatus: 'completed', status: 'success' }]);
      expect(persistTerminal).toHaveBeenCalledWith(ds, expect.objectContaining({ status: 'completed' }),
        expect.objectContaining({ workerGeneration: expect.any(Number) }));
      expect(persistTerminal.mock.calls.some(([, , ctx]) => ctx?.deliveryStatus === 'failed')).toBe(false);
    });

    function nativeFinal(ds: DaemonSession, turnId: string, text: string) {
      const output = { type: 'final_output', sessionId: ds.session.sessionId, turnId, content: text, lastUuid: 'native-' + turnId } as const;
      const { id, fingerprint } = outputSnapshot(ds.larkAppId, output);
      return { ...output, handoff: { version: 2, id, fingerprint, token: 'trial' } } as const;
    }

    it.each([false, true])('settles the first late empty terminal against its retired execution and exact native receipt (native owner=%s)', async hasOwner => {
      const { ds, key, terminal, ledger } = incident('retired_' + hasOwner, true, true);
      const controller = controllerForSession(ds)!;
      const producer = controller.store.read(controller.ref)!.worker!;
      const bind = (id: string) => {
        const runtime = controller.reserveBinding(id, producer);
        controller.bindRuntime(id, producer, { backend: 'tmux', physicalId: id, proof: 'process_start' });
        return runtime;
      };
      const runtime = bind('fixture-original');
      const execution = controller.admitInput(key.turnId);
      controller.store.bindQueuedExecution(controller.ref, execution, runtime);
      controller.store.apply(controller.ref, { type: 'execution_phase', execution, runtime, phase: 'running' });
      const final = nativeFinal(ds, key.turnId, '原轮完整答复');
      let release!: () => void;
      const provider = new Promise<void>(resolve => { release = resolve; });
      sessionReplyMock.mockImplementationOnce(async (...args: any[]) => {
        await provider;
        await args[5]?.beforeWrite?.();
        return 'om_retired_provider_ack';
      });
      const inFlight = hasOwner ? deliver(ds, final) : undefined;
      try {
        if (hasOwner) await vi.waitFor(() => expect(sessionReplyMock).toHaveBeenCalledOnce());
        const successor = bind('fixture-successor');
        const next = controller.admitInput('om_followup');
        controller.store.bindQueuedExecution(controller.ref, next, successor);
        controller.store.apply(controller.ref, { type: 'execution_phase', execution: next, runtime: successor, phase: 'running' });
        ds.lastCliInputTurnId = next.turnId;
        ds.currentTurnId = next.turnId;
        const event = { ...terminal, sessionContract: { version: 2 as const, session: controller.ref, producer,
          eventId: producer.workerId + ':1', sequence: 1, scope: { runtime, execution } } };
        expect(controller.gateway.admit('turn_terminal', event.sessionContract, producer).kind).toBe('historical');
        await deliver(ds, event);
        expect(readOrigin).toHaveBeenCalledOnce();
        expect(readEvidence).not.toHaveBeenCalled();
        expect(selectSummary).not.toHaveBeenCalled();
        expect(persistTerminal).toHaveBeenCalledWith(ds, expect.objectContaining({ status: 'completed', turnId: key.turnId }),
          expect.objectContaining({ deliveryStatus: 'pending' }));
        if (hasOwner) {
          expect(finished).toEqual([]);
          expect(ledger.readFinalForAttempt(key)).toBeUndefined();
        }
      } finally { release(); await inFlight; }
      const status = hasOwner ? 'completed' : 'failed';
      await vi.waitFor(() => expect(finished).toMatchObject([{ turnId: key.turnId, terminalStatus: status }]), { timeout: 7500 });
      const db = openDatabaseSyncOrThrow(join(dataDir, 'botmux-feedback.sqlite'), { readOnly: true });
      try {
        expect(db.prepare('select status from turn_terminals where bot_app_id=? and session_id=? and turn_id=?')
          .get(ds.larkAppId, key.sessionId, key.turnId)).toMatchObject({ status });
      } finally { db.close(); }
      expect(sessionReplyMock).toHaveBeenCalledTimes(hasOwner ? 1 : 0);
      expect(ledger.readFinalForAttempt(key)?.messageId).toBe(hasOwner ? 'om_retired_provider_ack' : undefined);
    });

    it.each(['persisted', 'arrives_before_recovery', 'provider_in_flight'] as const)(
      'leaves the native final with its original owner when %s', async timing => {
        const { ds, key, terminal, ledger } = incident('native_' + timing);
        const journal = outputDeliveryJournal(dataDir, ds.larkAppId);
        const final = nativeFinal(ds, key.turnId, '正常原生正文-' + timing);
        const publishedId = 'om_native_' + timing;
        let releaseSummary!: () => void;
        const summaryGate = new Promise<void>(resolve => { releaseSummary = resolve; });
        selectSummary.mockImplementation(async () => { await summaryGate; return { kind: 'recovered', text: '不应投递的补交草稿' }; });
        let releaseSend!: () => void;
        const providerGate = new Promise<void>(resolve => { releaseSend = resolve; });
        sessionReplyMock.mockImplementation(async (...args: any[]) => {
          if (timing === 'provider_in_flight' && args[2] === 'interactive') await providerGate;
          await args[5]?.beforeWrite?.();
          return publishedId;
        });
        let originalOutput: Promise<void> | undefined;
        let emptyTurn: Promise<void> | undefined;
        try {
          if (timing === 'persisted') {
            journal.accept(outputSnapshot(ds.larkAppId, final), journal.sink(key.sessionId, key.turnId)!);
            emptyTurn = deliver(ds, terminal);
            await emptyTurn;
            expect(readOrigin).toHaveBeenCalledOnce();
            expect(readEvidence).not.toHaveBeenCalled();
            expect(selectSummary).not.toHaveBeenCalled();
            expect(sessionReplyMock).not.toHaveBeenCalled();
            expect(finished).toEqual([]);
            expect(persistTerminal).toHaveBeenCalledWith(ds, expect.objectContaining({ status: 'completed' }),
              expect.objectContaining({ deliveryStatus: 'pending' }));
            originalOutput = deliver(ds, final);
          } else {
            emptyTurn = deliver(ds, terminal);
            await vi.waitFor(() => expect(selectSummary).toHaveBeenCalledOnce());
            originalOutput = deliver(ds, final);
            if (timing === 'arrives_before_recovery') await originalOutput;
            else {
              await vi.waitFor(() => expect(sessionReplyMock).toHaveBeenCalledOnce());
              expect(ledger.read(key)?.publication).toBeDefined();
            }
            releaseSummary();
            await vi.waitFor(() => expect(persistTerminal).toHaveBeenCalled());
            expect(persistTerminal.mock.calls.some(([, , ctx]) => ctx?.deliveryStatus === 'failed')).toBe(false);
            if (timing === 'provider_in_flight') {
              expect(finished).toEqual([]);
              expect(persistTerminal).toHaveBeenCalledWith(ds, expect.objectContaining({ status: 'completed' }),
                expect.objectContaining({ deliveryStatus: 'pending' }));
            }
            releaseSend();
          }
        } finally { releaseSummary(); releaseSend(); await Promise.all([emptyTurn, originalOutput]); }
        await settle(ds);
        expect(sessionReplyMock).toHaveBeenCalledTimes(1);
        expect(sessionReplyMock.mock.calls[0]?.[2]).toBe('interactive');
        expect(sessionReplyMock.mock.calls[0]?.[1]).toContain(final.content);
        expect(ledger.readFinalForAttempt(key)?.messageId).toBe(publishedId);
        // Reconciliation must finish without another terminal or another user message.
        await vi.waitFor(() => expect(finished).toMatchObject([
          { turnId: key.turnId, terminalStatus: 'completed', status: 'success' },
        ]), { timeout: 7500 });
        if (timing !== 'arrives_before_recovery') {
          const store = await getSkillFeedbackStore(dataDir);
          await vi.waitFor(async () => expect(await store.findDeliveryByPlatformMessage('lark', ds.larkAppId, publishedId))
            .toMatchObject({ status: 'completed', sessionId: key.sessionId, turnId: key.turnId }), { timeout: 7500 });
        }
        await deliver(ds, terminal);
        expect(finished).toHaveLength(1);
        expect(journal.forTurn(key.sessionId, key.turnId)).toMatchObject([
          { state: 'settled', output: { lastUuid: final.lastUuid }, receipt: { status: 'delivered', messageId: publishedId } },
        ]);
      });

    it('publishes one failed delivery only after the native output permanently loses its frozen destination', async () => {
      const { ds, key, terminal, ledger } = incident('native_rejected');
      const journal = outputDeliveryJournal(dataDir, ds.larkAppId);
      const final = nativeFinal(ds, key.turnId, '禁止改发到其他群的正文');
      journal.accept(outputSnapshot(ds.larkAppId, final), journal.sink(key.sessionId, key.turnId)!);
      await deliver(ds, terminal);
      expect(finished).toEqual([]);
      expect(persistTerminal).toHaveBeenCalledWith(ds, expect.objectContaining({ status: 'completed' }),
        expect.objectContaining({ deliveryStatus: 'pending' }));
      // Force the real frozen-channel guard to return a terminal rejection.
      ds.chatId = 'oc_different_group';
      await deliver(ds, final);
      await vi.waitFor(() => expect(finished).toMatchObject([
        { turnId: key.turnId, terminalStatus: 'failed', status: 'error' },
      ]), { timeout: 7500 });
      expect(journal.forTurn(key.sessionId, key.turnId)).toMatchObject([{ state: 'rejected' }]);
      expect(ledger.readFinalForAttempt(key)).toBeUndefined();
      expect(sessionReplyMock.mock.calls.some(([, body]) => String(body).includes(final.content))).toBe(false);
      expect(selectSummary).not.toHaveBeenCalled();
      const db = openDatabaseSyncOrThrow(join(dataDir, 'botmux-feedback.sqlite'), { readOnly: true });
      try {
        expect(db.prepare('select status from turn_terminals where bot_app_id=? and session_id=? and turn_id=?')
          .get(ds.larkAppId, key.sessionId, key.turnId)).toMatchObject({ status: 'failed' });
      } finally { db.close(); }
      await deliver(ds, terminal);
      expect(finished).toHaveLength(1);
    });

    it('does not recover a legitimately silent unmentioned topic or a silent scheduled turn', async () => {
      Object.assign(botConfig, { cliId: 'codex', imEmptyReplyRecovery: true, replyDelivery: 'transcript' });
      for (const turnId of ['om_silent_nonmention', 'schedule:quiet:fixture']) {
        const ds = makeDs();
        ds.session.cliId = 'codex';
        bindLarkTurn(ds, turnId);
        ds.session.promptInjection = 'none';
        if (turnId.startsWith('schedule:')) armSilentScheduledTurn(ds, turnId);
        else recordTurnExplicitMention(ds, turnId, false);
        __testOnly_setupWorkerHandlers(ds, ds.worker as any);
        await deliver(ds, terminalMsg(turnId, { outputDisposition: 'nothing_to_send' }));
        await settle(ds);
      }
      expect(readEvidence).not.toHaveBeenCalled();
      expect(selectSummary).not.toHaveBeenCalled();
      expect(sessionReplyMock).not.toHaveBeenCalled();
    });

    it.each([undefined, 'host_execution', 'settled'] as const)('leaves an absorbed input with its host (coverage=%s)', async coverage => {
      const hostDelivered = coverage === 'settled';
      const { ds, key, terminal, ledger } = incident('absorbed_' + coverage);
      const host = { ...key, turnId: 'om_shared_host' };
      bindLarkTurn(ds, host.turnId, original.rootMessageId);
      bindLarkTurn(ds, key.turnId, original.rootMessageId);
      if (hostDelivered) {
        await ledger.execute(host, 'final', 'combined result', async () => 'om_shared_result',
          { resolveSettledAbsorbedTurnIds: () => [key.turnId] });
      }
      await deliver(ds, { ...terminal, absorbedIntoTurnId: host.turnId, absorbedCoverage: coverage });
      await settle(ds);
      expect(readOrigin).not.toHaveBeenCalled();
      expect(readEvidence).not.toHaveBeenCalled();
      expect(selectSummary).not.toHaveBeenCalled();
      expect(ledger.readFinalForAttempt(key)).toBeUndefined();
      if (hostDelivered) {
        expect(ledger.readFinalForAttempt(host)?.messageId).toBe('om_shared_result');
        expect(sessionReplyMock).not.toHaveBeenCalled();
      } else {
        expect(sessionReplyMock).toHaveBeenCalledExactlyOnceWith(expect.anything(), t('worker.required_reply_missing'), 'text',
          ds.larkAppId, key.turnId, expect.objectContaining({ replyTarget: original }));
      }
    });

    it('keeps an existing required-reply policy when no eligible original mention can be proved', async () => {
      const { ds, key, terminal } = incident('unproven_mention');
      readOrigin.mockReturnValue(undefined);
      await deliver(ds, terminal);
      await settle(ds);
      expect(readOrigin).toHaveBeenCalledOnce();
      expect(readEvidence).not.toHaveBeenCalled();
      expect(selectSummary).not.toHaveBeenCalled();
      expect(sessionReplyMock).toHaveBeenCalledExactlyOnceWith(expect.anything(),
        t('worker.required_reply_missing'), 'text', ds.larkAppId, key.turnId,
        expect.objectContaining({ replyTarget: original }));
      expect(persistTerminal.mock.calls.some(([, , ctx]) => ctx?.deliveryStatus === 'failed')).toBe(false);
    });

    it('bypasses recovery and additional publication for a confirmed original final', async () => {
      const { ds, key, terminal, ledger } = incident('already_received');
      await ledger.execute(key, 'final', '原始完整结果', async () => 'om_original_final');
      await deliver(ds, terminal);
      await settle(ds);
      expect(readEvidence).not.toHaveBeenCalled();
      expect(selectSummary).not.toHaveBeenCalled();
      expect(sessionReplyMock).not.toHaveBeenCalled();
      expect(ledger.readFinalForAttempt(key)?.messageId).toBe('om_original_final');
    });

    it.each([false, true])('preserves unknown provider outcome even with an unrelated journal row (%s)', async unrelated => {
      const { ds, key, terminal, ledger } = incident('provider_unknown_' + unrelated);
      const dispatch = vi.fn(async () => { throw new Error('transport lost after write'); });
      await expect(ledger.execute(key, 'final', '原结果正文', dispatch, { fenced: true })).rejects.toThrow();
      const pending = ledger.read(key)?.publication;
      expect(pending).toBeDefined();
      if (unrelated) {
        const journal = outputDeliveryJournal(dataDir, ds.larkAppId);
        const other = nativeFinal(ds, key.turnId, '同轮另一条独立输出');
        journal.accept(outputSnapshot(ds.larkAppId, other), journal.sink(key.sessionId, key.turnId)!);
      }
      await deliver(ds, terminal, terminal);
      await settle(ds);
      // Admission now proves that the original group participant addressed this bot
      // before it may expose even the existence of an unconfirmed publication.
      expect(readOrigin).toHaveBeenCalledOnce();
      expect(readEvidence).not.toHaveBeenCalled();
      expect(selectSummary).not.toHaveBeenCalled();
      expect(dispatch).toHaveBeenCalledOnce();
      const notice = existingImDeliveryOutput({ dataDir, key, journal: outputDeliveryJournal(dataDir, ds.larkAppId) }, ledger);
      expect(notice?.kind).toBe('uncertain');
      expect(sessionReplyMock).toHaveBeenCalledExactlyOnceWith(expect.anything(), notice?.kind === 'uncertain' && notice.text, 'text',
        ds.larkAppId, key.turnId, expect.objectContaining({ replyTarget: original }));
      expect(ledger.read(key)?.publication).toEqual(pending);
      expect(ledger.readFinalForAttempt(key)).toBeUndefined();
    });

    it('drops recovery when a human follow-up takes over while the summary is pending', async () => {
      const { ds, key, terminal, ledger } = incident('manual_takeover');
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      selectSummary.mockImplementationOnce(async () => {
        await gate;
        return { kind: 'recovered', text: '旧回合结果' };
      });
      const pending = deliver(ds, terminal);
      await vi.waitFor(() => expect(selectSummary).toHaveBeenCalledOnce());
      ds.lastCliInputTurnId = 'om_human_followup';
      ds.currentTurnId = ds.lastCliInputTurnId;
      release();
      await pending;
      await settle(ds);
      expect(sessionReplyMock).not.toHaveBeenCalled();
      expect(ledger.readFinalForAttempt(key)).toBeUndefined();
    });

    it('suppresses the recovered answer and its transport notice after human takeover at the provider boundary', async () => {
      const { ds, key, terminal, ledger } = incident('provider_takeover');
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const writes: string[] = [];
      const answer = 'Original answer awaiting delivery.';
      selectSummary.mockResolvedValue({ kind: 'recovered', text: answer });
      sessionReplyMock.mockImplementation(async (...args: any[]) => {
        await gate;
        await args[5]?.beforeWrite?.();
        writes.push(args[2]);
        return 'om_provider_reply';
      });
      const handling = deliver(ds, terminal);
      try {
        await vi.waitFor(() => expect(sessionReplyMock).toHaveBeenCalledWith(expect.anything(),
          expect.stringContaining(answer), 'interactive', ds.larkAppId, key.turnId, expect.anything()));
        ds.currentTurnId = 'om_human_successor';
        ds.lastCliInputTurnId = ds.currentTurnId;
      } finally {
        release();
        await handling;
      }
      await settle(ds);
      expect(writes).toEqual([]);
      expect(ledger.readFinalForAttempt(key)).toBeUndefined();
    });

    it('preserves an unknown third provider write in a multipart final', async () => {
      const { ds, key, terminal, ledger } = incident('multipart_unknown');
      const observed: number[] = [];
      await expect(ledger.executeNonIdempotentSequence(key, 'final', 'original multipart reply', 4, async (index, effect) => {
        effect.providerRequestStarted();
        observed.push(index);
        if (index === 2) throw new Error('connection closed after provider request');
      }, 'om_destination')).rejects.toThrow();
      const previous = ledger.read(key)?.nonIdempotentSequence;
      expect(previous).toMatchObject({ completedSteps: 2, inFlightStep: 2, stepCount: 4 });
      await deliver(ds, terminal, terminal);
      await settle(ds);
      expect(ledger.read(key)?.nonIdempotentSequence).toEqual(previous);
      expect(observed).toEqual([0, 1, 2]);
      expect(readEvidence).not.toHaveBeenCalled();
      expect(selectSummary).not.toHaveBeenCalled();
    });

    it('prefers the confirmed original final when feedback storage is busy', async () => {
      const { ds, key, ledger } = incident('delayed_feedback');
      initWorkerPool({ larkAppId: ds.larkAppId, sessionReply: sessionReplyMock, getSessionWorkingDir: () => '/tmp',
        getActiveCount: () => 1, closeSession: vi.fn(), onTurnTerminal: persistTerminal } as any);
      const { __testOnly_pumpFinalOutputHandoffs: pump } = await import('../src/core/worker-pool.js');
      const { getTurnTerminalPersistenceHealth } = await import('../src/services/turn-completion-events.js');
      const journal = outputDeliveryJournal(dataDir, ds.larkAppId);
      journal.rememberImDeliveryTerminal({ sessionId: key.sessionId, turnId: key.turnId, chatId: ds.chatId,
        senderOpenId: participant, historicalUnanswered: true, historicalWithoutBackground: true });
      await getSkillFeedbackStore(dataDir);
      const blocker = openDatabaseSyncOrThrow(join(dataDir, 'botmux-feedback.sqlite'));
      blocker.exec('BEGIN IMMEDIATE');
      const first = pump();
      let second: Promise<void> | undefined;
      try {
        await vi.waitFor(() => expect(getTurnTerminalPersistenceHealth().pending).toBeGreaterThan(0));
        await ledger.execute(key, 'final', 'confirmed original reply', async () => 'om_provider_ack');
        expect(ledger.readFinalForAttempt(key)?.messageId).toBe('om_provider_ack');
        second = pump();
      } finally {
        blocker.exec('ROLLBACK');
        blocker.close();
        await first;
        await second;
      }
      await pump();
      const db = openDatabaseSyncOrThrow(join(dataDir, 'botmux-feedback.sqlite'), { readOnly: true });
      try {
        expect(db.prepare('SELECT status FROM turn_terminals WHERE bot_app_id=? AND session_id=? AND turn_id=?')
          .get(ds.larkAppId, key.sessionId, key.turnId)).toMatchObject({ status: 'completed' });
      } finally { db.close(); }
      expect(finished).toMatchObject([{ turnId: key.turnId, terminalStatus: 'completed' }]);
    });

    it('uses the existing missing-reply notice with the recovery switch absent', async () => {
      const { ds, key, terminal } = incident('default_off', false);
      await deliver(ds, terminal);
      await settle(ds);
      expect(readEvidence).not.toHaveBeenCalled();
      expect(selectSummary).not.toHaveBeenCalled();
      expect(sessionReplyMock).toHaveBeenCalledExactlyOnceWith(expect.anything(),
        t('worker.required_reply_missing'), 'text', ds.larkAppId, key.turnId,
        expect.objectContaining({ replyTarget: original }));
    });
  });

  it('waits for background zero before reporting an empty required reply', async () => {
    const ds = makeDs();
    const turnId = 'om_required_background_empty';
    bindLarkTurn(ds, turnId, 'om_original_topic');
    const appId = ds.larkAppId;
    const sessionId = ds.session.sessionId;
    ds.initConfig = { finalOutputHandoff: { version: 2, token: 'trial', frozenImOnly: true } } as DaemonSession['initConfig'];
    const target = { mode: 'thread', rootMessageId: 'om_original_topic' } as const;
    ds.lastScreenStatus = 'working';
    ds.lastScreenContent = 'working';
    ds.workerReady = true;
    ds.activeTurnId = turnId;
    ds.activeDispatchAttempt = 2;
    outputDeliveryJournal(dataDir, appId).rememberSink(sessionId, turnId,
      { kind: 'im', context: { target }, chatId: ds.chatId, chatType: ds.chatType, answerRequired: true });
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    await deliver(ds, terminalMsg(turnId, {
      dispatchAttempt: 2,
      outputDisposition: 'empty_answer',
      backgroundTasks: 1,
    }));
    await settle(ds);

    expect(sessionReplyMock).not.toHaveBeenCalled();
    expect([...ds.requiredReplyCotHolds!.values()]).toEqual([{
      turnId,
      dispatchAttempt: 2,
      finishStatus: 'failed',
      replyPending: false,
      backgroundPending: true,
    }]);
    expect([...ds.pendingRequiredReplyMissingReceipts!.values()]).toEqual([
      expect.objectContaining({ turnId, dispatchAttempt: 2 }),
    ]);

    await deliver(ds, {
      type: 'screen_update',
      content: 'ready',
      status: 'idle',
      // The tracker is worker-wide: by the time it drains, a newer turn may
      // own the screen tuple. The older empty required turn must still close.
      turnId: 'om_newer_screen_turn',
      dispatchAttempt: 1,
    } as WorkerToDaemon);
    await settle(ds);

    expect(ds.lastScreenStatus).toBe('idle');
    expect(ds.requiredReplyCotHolds).toBeUndefined();
    expect(ds.pendingRequiredReplyMissingReceipts).toBeUndefined();
    expect(sessionReplyMock).toHaveBeenCalledExactlyOnceWith(expect.anything(),
      expect.stringMatching(/未生成可交付答复|without an answer to deliver/), 'text', appId, turnId,
      expect.objectContaining({ replyTarget: target, sourceSessionId: sessionId }));
  });

  it('retries a failed missing-reply notice when the same terminal is replayed after background zero', async () => {
    const ds = makeDs();
    const turnId = 'om_required_background_replay';
    bindLarkTurn(ds, turnId, 'om_original_topic');
    ds.initConfig = { finalOutputHandoff: { version: 2, token: 'trial', frozenImOnly: true } } as DaemonSession['initConfig'];
    ds.lastScreenStatus = 'working';
    ds.lastScreenContent = 'working';
    ds.workerReady = true;
    ds.activeTurnId = turnId;
    ds.activeDispatchAttempt = 2;
    const target = { mode: 'thread', rootMessageId: 'om_original_topic' } as const;
    outputDeliveryJournal(dataDir, ds.larkAppId).rememberSink(ds.session.sessionId, turnId,
      { kind: 'im', context: { target }, chatId: ds.chatId, chatType: ds.chatType, answerRequired: true });
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    sessionReplyMock.mockRejectedValueOnce(new Error('first notice failed'))
      .mockResolvedValueOnce('om_missing_retry' as any);

    await deliver(ds, terminalMsg(turnId, {
      dispatchAttempt: 2, outputDisposition: 'empty_answer', backgroundTasks: 1,
    }));
    await deliver(ds, {
      type: 'screen_update', content: 'ready', status: 'idle',
      turnId: 'om_newer_screen_turn', dispatchAttempt: 1,
    } as WorkerToDaemon);
    await vi.waitFor(() => expect(sessionReplyMock).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(ds.silentReceiptTurnIds?.has(turnId)).not.toBe(true));

    await deliver(ds, terminalMsg(turnId, {
      dispatchAttempt: 2, outputDisposition: 'empty_answer', backgroundTasks: 1,
    }));

    await vi.waitFor(() => expect(sessionReplyMock).toHaveBeenCalledTimes(2));
    expect(ds.pendingRequiredReplyMissingReceipts).toBeUndefined();
  });

  it('cancels a missing-reply notice at beforeWrite when the exact final wins the race', async () => {
    const ds = makeDs();
    const turnId = 'om_required_before_write_race';
    bindLarkTurn(ds, turnId, 'om_original_topic');
    const appId = ds.larkAppId;
    const sessionId = ds.session.sessionId;
    ds.initConfig = { finalOutputHandoff: { version: 2, token: 'trial', frozenImOnly: true } } as DaemonSession['initConfig'];
    const target = { mode: 'thread', rootMessageId: 'om_original_topic' } as const;
    outputDeliveryJournal(dataDir, appId).rememberSink(sessionId, turnId,
      { kind: 'im', context: { target }, chatId: ds.chatId, chatType: ds.chatType, answerRequired: true });
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    const ledger = new TurnSendLedger(dataDir);
    let providerEffects = 0;
    sessionReplyMock.mockImplementationOnce(async (...args: any[]) => {
      await ledger.execute({ larkAppId: appId, sessionId, turnId, dispatchAttempt: 2 },
        'final', 'real answer', async () => 'om_real_answer');
      await args[5]?.beforeWrite?.();
      providerEffects++;
      return 'om_false_missing';
    });

    await deliver(ds, terminalMsg(turnId, {
      dispatchAttempt: 2, outputDisposition: 'empty_answer',
    }));
    await vi.waitFor(() => expect(sessionReplyMock).toHaveBeenCalledOnce());
    await settle(ds);

    expect(providerEffects).toBe(0);
    expect(ds.silentReceiptTurnIds?.has(turnId)).toBe(true);
    await deliver(ds, terminalMsg(turnId, {
      dispatchAttempt: 2, outputDisposition: 'empty_answer',
    }));
    await settle(ds);
    expect(sessionReplyMock).toHaveBeenCalledOnce();
  });

  it.each(['background_zero', 'cli_loss'] as const)(
    'does not lose an empty required reply notice when %s races terminal persistence', async settlement => {
      const ds = makeDs();
      const turnId = `om_required_race_${settlement}`;
      bindLarkTurn(ds, turnId, 'om_original_topic');
      const appId = ds.larkAppId;
      const sessionId = ds.session.sessionId;
      ds.initConfig = { finalOutputHandoff: { version: 2, token: 'trial', frozenImOnly: true } } as DaemonSession['initConfig'];
      const target = { mode: 'thread', rootMessageId: 'om_original_topic' } as const;
      ds.lastScreenStatus = 'working';
      ds.lastScreenContent = 'working';
      ds.workerReady = true;
      ds.activeTurnId = turnId;
      ds.activeDispatchAttempt = 2;
      outputDeliveryJournal(dataDir, appId).rememberSink(sessionId, turnId,
        { kind: 'im', context: { target }, chatId: ds.chatId, chatType: ds.chatType, answerRequired: true });
      __testOnly_setupWorkerHandlers(ds, ds.worker as any);
      let releasePersist!: () => void;
      terminalPersistGate = new Promise<void>(resolve => { releasePersist = resolve; });

      const terminalDelivery = deliver(ds, terminalMsg(turnId, {
        dispatchAttempt: 2,
        outputDisposition: 'empty_answer',
        backgroundTasks: 1,
      }));
      await vi.waitFor(() => {
        expect(ds.requiredReplyCotHolds?.size).toBe(1);
        expect(ds.pendingRequiredReplyMissingReceipts?.size).toBe(1);
      });

      if (settlement === 'background_zero') {
        await deliver(ds, {
          type: 'screen_update', content: 'ready', status: 'idle',
          turnId: 'om_newer_screen_turn', dispatchAttempt: 1,
        } as WorkerToDaemon);
      } else {
        const settleCliLoss = loadWorkerPoolFunction<(session: DaemonSession) => boolean>(
          'settleBackgroundStateOnCliLoss',
          { finalizeCotMessage: vi.fn() },
        );
        settleCliLoss(ds);
      }
      expect(ds.requiredReplyCotHolds).toBeUndefined();
      expect(ds.pendingRequiredReplyMissingReceipts).toBeUndefined();
      expect(sessionReplyMock).not.toHaveBeenCalled();

      releasePersist();
      await terminalDelivery;
      await settle(ds);

      expect(sessionReplyMock).toHaveBeenCalledExactlyOnceWith(expect.anything(),
        expect.stringMatching(/未生成可交付答复|without an answer to deliver/), 'text', appId, turnId,
        expect.objectContaining({ replyTarget: target, sourceSessionId: sessionId }));
      expect(ds.pendingRequiredReplyMissingReceipts).toBeUndefined();
    },
  );

  it('posts no completed strip while the turn ended with background tasks running', async () => {
    const ds = makeDs();
    bindLarkTurn(ds, 'om_turn_background');
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    await deliver(ds, terminalMsg('om_turn_background', { backgroundTasks: 1 }));
    await settle(ds);

    expect(sessionReplyMock).not.toHaveBeenCalled();
    expect(buildTurnTerminalReceiptCard).not.toHaveBeenCalled();
  });

  it('still posts the strip when a suspend is queued for the turn, then carries the suspend out', async () => {
    // The suspend route queues `botmux suspend` while the session works; the
    // turn's terminal is where it may run. It must not take the worker before
    // the terminal's own receipt work has started.
    __testOnly_setSuspendBackingVerifier(() => true);
    try {
      const ds = makeDs();
      ds.initConfig = { backendType: 'tmux' } as any;
      ds.lastScreenStatus = 'idle';
      ds.pendingSuspendReason = 'manual_suspend';
      bindLarkTurn(ds, 'om_turn_queued_suspend');
      const worker = ds.worker as any;
      __testOnly_setupWorkerHandlers(ds, worker);

      await deliver(ds, terminalMsg('om_turn_queued_suspend'));

      await vi.waitFor(() => expect(sessionReplyMock).toHaveBeenCalledTimes(1));
      expect(buildTurnTerminalReceiptCard).toHaveBeenCalledWith('completed', expect.anything());
      await vi.waitFor(() => expect(worker.send).toHaveBeenCalledWith({ type: 'suspend' }));
      expect(ds.worker).toBe(null);
      expect(ds.pendingSuspendReason).toBeUndefined();
    } finally {
      __testOnly_setSuspendBackingVerifier();
    }
  });

  it.each(['traex', 'codex'] as const)('patches only the last standard reply footer (%s)', async cliId => {
    const ds = makeDs();
    botConfig.cliId = cliId;
    ds.session.cliId = cliId;
    bindLarkTurn(ds, 'om_turn_card');
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', {
      type: 'explicit_reply_observed',
      turnId: 'om_turn_card',
      messageId: 'om_answer_card',
      responseKind: 'final',
      terminalCarrier: 'standard_reply_card',
    } satisfies WorkerToDaemon);
    (ds.worker as any).emit('message', terminalMsg('om_turn_card'));

    await vi.waitFor(() => expect(patchCardStreamElement).toHaveBeenCalledWith(
      'app_test', 'card_answer', 'botmux_reply_footer',
      { content: 'brand terminal:completed' }, 1,
      expect.stringMatching(/^trf_[0-9a-f]{47}$/), 'om_answer_card',
    ));
    // A message read is a normalized representation, not a lossless update payload.
    expect(updateMessage).not.toHaveBeenCalled();
    expect(getMessageDetail).toHaveBeenCalledWith(
      'app_test',
      'om_answer_card',
      { userCardContent: true },
    );
    expect(sessionReplyMock).not.toHaveBeenCalled();
  });

  it('does not patch a footer that already carries the receipt (a replayed terminal)', async () => {
    const ds = makeDs();
    bindLarkTurn(ds, 'om_turn_replayed');
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    vi.mocked(getMessageDetail).mockResolvedValueOnce({
      items: [{ chat_id: 'oc_chat', msg_type: 'interactive', body: {
        content: JSON.stringify({ schema: '2.0', body: { elements: [
          { tag: 'markdown', content: 'answer' },
          { tag: 'markdown', element_id: 'botmux_reply_footer', content: 'brand terminal:completed' },
        ] } }),
      } }],
    } as any);
    (ds.worker as any).emit('message', {
      type: 'explicit_reply_observed', turnId: 'om_turn_replayed', messageId: 'om_answer_card',
      responseKind: 'final', terminalCarrier: 'standard_reply_card',
    } satisfies WorkerToDaemon);
    await deliver(ds, terminalMsg('om_turn_replayed'));
    await settle(ds);
    expect(getMessageDetail).toHaveBeenCalledWith('app_test', 'om_answer_card', { userCardContent: true });
    expect(patchCardStreamElement).not.toHaveBeenCalled();
    // ...and it is not mistaken for an unpatchable card that needs a strip.
    expect(sessionReplyMock).not.toHaveBeenCalled();
  });

  it.each([true, false])('next-step row on the completed reply card (switch on: %s)', async enabled => {
    // Default is ON; the off case must persist an explicit false (absence = on).
    botConfig.replyCardNextStep = enabled ? true : false;
    const ds = makeDs();
    bindLarkTurn(ds, 'om_turn_next');
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    (ds.worker as any).emit('message', {
      type: 'explicit_reply_observed', turnId: 'om_turn_next', messageId: 'om_answer_card',
      responseKind: 'final', terminalCarrier: 'standard_reply_card',
    } satisfies WorkerToDaemon);
    await deliver(ds, terminalMsg('om_turn_next'));
    await settle(ds);
    expect(patchCardStreamElement).toHaveBeenCalledTimes(1);
    await deliver(ds, { type: 'prompt_suggestion', text: 'CI 绿了就合', turnId: 'om_turn_next' });
    await nextStepIdle(ds);
    if (!enabled) {
      expect(insertCardElements).not.toHaveBeenCalled();
      return;
    }
    expect(insertCardElements).toHaveBeenCalledTimes(1);
    const [app, cardId, placement, elements, sequence, uuid, messageId] = vi.mocked(insertCardElements).mock.calls[0];
    expect([app, cardId, messageId]).toEqual(['app_test', 'card_answer', 'om_answer_card']);
    expect(placement).toEqual({ type: 'insert_before', targetElementId: 'botmux_reply_footer' });
    expect((elements[0] as any).element_id).toBe('botmux_next_step');
    expect(JSON.stringify(elements[0])).toContain('CI 绿了就合');
    // Strictly after the footer receipt's fixed CardKit sequence.
    expect(sequence).toBeGreaterThan(1);
    expect(uuid).toMatch(/^nxs_[0-9a-f]{40}$/);
  });

  it.each([true, false])('recap panel on the completed reply card only once the CLI recaps the turn (switch on: %s)', async enabled => {
    // Default is ON; the off case must persist an explicit false (absence = on).
    botConfig.replyCardRecap = enabled ? true : false;
    const ds = makeDs();
    ds.workingDir = '/work/app';
    bindLarkTurn(ds, 'om_turn_recap');
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    (ds.worker as any).emit('message', {
      type: 'explicit_reply_observed', turnId: 'om_turn_recap', messageId: 'om_answer_card',
      responseKind: 'final', terminalCarrier: 'standard_reply_card',
    } satisfies WorkerToDaemon);
    // A failed-then-settled turn: its first terminal was ambiguous.
    await deliver(ds, terminalMsg('om_turn_recap', { status: 'ambiguous' }));
    await deliver(ds, terminalMsg('om_turn_recap'));
    await settle(ds);
    await recapIdle(ds);
    // The card settled, but the CLI has not recapped the turn: no panel.
    expect(insertCardElements).not.toHaveBeenCalled();
    await deliver(ds, { type: 'cli_recap', text: AWAY_SUMMARY, turnId: 'om_turn_recap' });
    await recapIdle(ds);
    if (!enabled) {
      expect(insertCardElements).not.toHaveBeenCalled();
      expect(replaceCardElement).not.toHaveBeenCalled();
      return;
    }
    expect(insertCardElements).toHaveBeenCalledTimes(1);
    const [app, cardId, placement, elements, sequence, uuid, messageId] = vi.mocked(insertCardElements).mock.calls[0];
    expect([app, cardId, messageId]).toEqual(['app_test', 'card_answer', 'om_answer_card']);
    expect(placement).toEqual({ type: 'insert_before', targetElementId: 'botmux_reply_footer' });
    expect(elements[0]).toMatchObject({ tag: 'collapsible_panel', element_id: 'botmux_turn_recap', expanded: false });
    expect(JSON.stringify(elements[0])).toContain(AWAY_SUMMARY);
    expect(sequence).toBeGreaterThan(1);
    expect(uuid).toMatch(/^rcp_[0-9a-f]{40}$/);
    // A later summary of the same turn: the same panel, updated in place.
    await deliver(ds, { type: 'cli_recap', text: `${AWAY_SUMMARY}（更新）`, turnId: 'om_turn_recap' });
    await recapIdle(ds);
    expect(insertCardElements).toHaveBeenCalledTimes(1);
    expect(replaceCardElement).toHaveBeenCalledTimes(1);
    const replaced = vi.mocked(replaceCardElement).mock.calls[0];
    expect(replaced.slice(0, 3)).toEqual(['app_test', 'card_answer', 'botmux_turn_recap']);
    expect(JSON.stringify(replaced[3])).toContain('（更新）');
    expect(replaced[4]).toBeGreaterThan(sequence);
    expect(replaced[6]).toBe('om_answer_card');
  });

  it.each([
    ['switch on, Claude Code', true, 'claude-code', true],
    ['switch off, Claude Code', false, 'claude-code', false],
    ['switch on, another CLI', true, 'codex', false],
  ] as const)('asks the worker to let the CLI recap the turn once its card settles (%s)', async (_label, recap, cliId, asked) => {
    Object.assign(botConfig, { replyCardRecap: recap });
    const ds = makeDs();
    ds.initConfig = { cliId } as any;
    (ds.worker as any).connected = true;
    bindLarkTurn(ds, 'om_turn_away');
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    (ds.worker as any).emit('message', {
      type: 'explicit_reply_observed', turnId: 'om_turn_away', messageId: 'om_answer_card',
      responseKind: 'final', terminalCarrier: 'standard_reply_card',
    } satisfies WorkerToDaemon);
    await deliver(ds, terminalMsg('om_turn_away'));
    // A replayed terminal for the same turn.
    await deliver(ds, terminalMsg('om_turn_away'));
    await settle(ds);
    await recapIdle(ds);
    const requests = vi.mocked((ds.worker as any).send).mock.calls.map((call: any[]) => call[0])
      .filter((msg: any) => msg?.type === 'away_summary_focus');
    expect(requests).toEqual(asked ? [{ type: 'away_summary_focus', turnId: 'om_turn_away' }] : []);
    // Nothing goes on the card until the CLI writes the recap.
    expect(insertCardElements).not.toHaveBeenCalled();
  });

  it('takes a raised hand down only when a later auxiliary result of that turn resolves its blocker', async () => {
    vi.mocked(getSession).mockReturnValue({ status: 'active' } as any);
    try {
      const ds = makeDs();
      const turnId = 'om_turn_blocked';
      bindLarkTurn(ds, turnId);
      __testOnly_setupWorkerHandlers(ds, ds.worker as any);
      const at = Date.now() - 1_000;
      const observed = (messageId: string, taskDelivery: 'blocked' | 'result', responseKind: 'final' | 'auxiliary', sentAtMs: number) => deliver(ds, {
        type: 'explicit_reply_observed', turnId, messageId, responseKind, deliveryKind: 'current_session_send',
        taskDelivery, sentAtMs, previewText: '权限已补，迁移跑完',
      });
      await observed('om_block', 'blocked', 'final', at);
      expect(ds.session.turnDeliveryBlocks?.[turnId]).toMatchObject({ at, messageId: 'om_block' });
      ds.agentAttention = { kind: 'blocked', reason: '缺权限', at, source: 'agent', turnId };
      await observed('om_final', 'result', 'final', at + 1);
      expect(ds.agentAttention).toBeDefined();
      await observed('om_result', 'result', 'auxiliary', at + 2);
      expect(ds.agentAttention).toBeUndefined();
      expect(ds.session.turnDeliveryBlocks?.[turnId]).toMatchObject({ resolvedBy: 'om_result' });
    } finally {
      vi.mocked(getSession).mockReturnValue(undefined);
    }
  });

  it('takes the hand down when the turn-end marker catch-up finds the resolving result', async () => {
    vi.mocked(getSession).mockReturnValue({ status: 'active' } as any);
    const markers = join(dataDir, 'turn-sends', 'sid-terminal-receipt.jsonl');
    try {
      const ds = makeDs();
      const turnId = 'om_turn_blocked_catchup';
      bindLarkTurn(ds, turnId);
      __testOnly_setupWorkerHandlers(ds, ds.worker as any);
      const at = Date.now() - 1_000;
      ds.agentAttention = { kind: 'blocked', reason: '缺权限', at, source: 'agent', turnId };
      mkdirSync(join(dataDir, 'turn-sends'), { recursive: true });
      writeFileSync(markers, [
        { messageId: 'om_block', sentAtMs: at, responseKind: 'final', taskDelivery: 'blocked' },
        { messageId: 'om_result', sentAtMs: at + 1, responseKind: 'auxiliary', taskDelivery: 'result', previewText: '权限已补' },
      ].map(m => JSON.stringify({ turnId, deliveryKind: 'current_session_send', ...m })).join('\n'));
      await deliver(ds, terminalMsg(turnId));
      await settle(ds);
      await vi.waitFor(() => expect(ds.agentAttention).toBeUndefined());
      expect(ds.session.turnDeliveryBlocks?.[turnId]).toMatchObject({ messageId: 'om_block', resolvedBy: 'om_result' });
    } finally {
      rmSync(markers, { force: true });
      vi.mocked(getSession).mockReturnValue(undefined);
    }
  });

  it('takes the ack down without DONE when a required-reply turn ends blocked', async () => {
    const ds = makeDs();
    const turnId = 'om_required_blocked';
    bindLarkTurn(ds, turnId, 'om_original_topic');
    const appId = ds.larkAppId;
    const sessionId = ds.session.sessionId;
    ds.initConfig = { finalOutputHandoff: { version: 2, token: 'trial', frozenImOnly: true } } as DaemonSession['initConfig'];
    outputDeliveryJournal(dataDir, appId).rememberSink(sessionId, turnId, {
      kind: 'im', context: { target: { mode: 'thread', rootMessageId: 'om_original_topic' } },
      chatId: ds.chatId, chatType: ds.chatType, answerRequired: true,
    });
    // `botmux send --attention --response-kind final`: the ledger holds the final, the marker says it is a blocker.
    await new TurnSendLedger(dataDir).execute({ larkAppId: appId, sessionId, turnId, dispatchAttempt: 2 },
      'final', 'attention', async () => 'om_block');
    ds.pendingAckReactions = [{ messageId: turnId, reactionId: 'rid_blocked' }];
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    await deliver(ds, {
      type: 'explicit_reply_observed', turnId, messageId: 'om_block', responseKind: 'final',
      deliveryKind: 'current_session_send', taskDelivery: 'blocked', sentAtMs: Date.now(), dispatchAttempt: 2,
    });
    await deliver(ds, terminalMsg(turnId, { dispatchAttempt: 2 }));
    await settle(ds);
    await vi.waitFor(() => expect(removeReaction).toHaveBeenCalledWith(appId, turnId, 'rid_blocked'));
    expect(addReaction).not.toHaveBeenCalledWith(appId, turnId, expect.anything());
  });

  it('does not clear a newer turn raised hand when an older turn blocker resolves', async () => {
    vi.mocked(getSession).mockReturnValue({ status: 'active' } as any);
    try {
      const ds = makeDs();
      const oldTurn = 'om_turn_old_block';
      const newTurn = 'om_turn_new_block';
      bindLarkTurn(ds, oldTurn);
      bindLarkTurn(ds, newTurn);
      __testOnly_setupWorkerHandlers(ds, ds.worker as any);
      const at = Date.now() - 2_000;
      const observed = (turnId: string, messageId: string, taskDelivery: 'blocked' | 'result', responseKind: 'final' | 'auxiliary', sentAtMs: number) => deliver(ds, {
        type: 'explicit_reply_observed', turnId, messageId, responseKind, deliveryKind: 'current_session_send',
        taskDelivery, sentAtMs, previewText: '权限已补，迁移跑完',
      });
      // The old turn raises and resolves its own blocker, taking its hand down.
      await observed(oldTurn, 'om_old_block', 'blocked', 'final', at);
      ds.agentAttention = { kind: 'blocked', reason: 'old needs permission', at, source: 'agent', turnId: oldTurn };
      await observed(oldTurn, 'om_old_result', 'result', 'auxiliary', at + 2);
      expect(ds.agentAttention).toBeUndefined();
      // The single agentAttention slot now belongs to a newer turn; a replayed
      // old-turn result must not clear the newer hand (cross-turn guard).
      ds.agentAttention = { kind: 'blocked', reason: 'new turn still blocked', at: at + 3, source: 'agent', turnId: newTurn };
      await observed(oldTurn, 'om_old_result', 'result', 'auxiliary', at + 2);
      expect(ds.agentAttention).toMatchObject({ source: 'agent', turnId: newTurn, reason: 'new turn still blocked' });
      // The new turn's own blocker then resolves and clears its hand.
      await observed(newTurn, 'om_new_block', 'blocked', 'final', at + 4);
      await observed(newTurn, 'om_new_result', 'result', 'auxiliary', at + 5);
      expect(ds.agentAttention).toBeUndefined();
      expect(ds.session.turnDeliveryBlocks?.[newTurn]).toMatchObject({ resolvedBy: 'om_new_result' });
    } finally {
      vi.mocked(getSession).mockReturnValue(undefined);
    }
  });

  it('human acknowledgement does not make a late blocked-turn final delivered', async () => {
    vi.mocked(getSession).mockReturnValue({ status: 'active' } as any);
    try {
      const ds = makeDs();
      const turnId = 'om_human_then_late_final';
      bindLarkTurn(ds, turnId);
      __testOnly_setupWorkerHandlers(ds, ds.worker as any);
      const at = Date.now() - 2_000;
      await deliver(ds, {
        type: 'explicit_reply_observed', turnId, messageId: 'om_block', dispatchAttempt: 1,
        sentAtMs: at, responseKind: 'final', deliveryKind: 'current_session_send',
        taskDelivery: 'blocked', previewText: '仍缺权限',
      });
      await deliver(ds, terminalMsg(turnId, { dispatchAttempt: 1 }));
      await vi.waitFor(() => expect(ds.session.lastTurn).toMatchObject({
        turnId, dispatchAttempt: 1, outcome: 'no_output', errorCode: 'task_blocked',
      }));
      expect(noteHumanTurnBlockResolved(ds, 'om_human', at + 1_000, turnId)).toBe(true);
      await deliver(ds, {
        type: 'explicit_reply_observed', turnId, messageId: 'om_late_final', dispatchAttempt: 1,
        responseKind: 'final', terminalCarrier: 'standard_reply_card',
      });
      expect(ds.session.turnDeliveryBlocks?.[turnId]).toMatchObject({ resolvedByHuman: true });
      expect(ds.session.lastTurn?.outcome).toBe('no_output');
    } finally {
      vi.mocked(getSession).mockReturnValue(undefined);
    }
  });

  it('does not clear a newer attempt hand when an older attempt result resolves', async () => {
    vi.mocked(getSession).mockReturnValue({ status: 'active' } as any);
    try {
      const ds = makeDs();
      const turnId = 'om_turn_attempt_hand';
      bindLarkTurn(ds, turnId);
      __testOnly_setupWorkerHandlers(ds, ds.worker as any);
      const at = Date.now() - 2_000;
      const observed = (messageId: string, taskDelivery: 'blocked' | 'result', dispatchAttempt: number, sentAtMs: number) => deliver(ds, {
        type: 'explicit_reply_observed', turnId, messageId, dispatchAttempt, sentAtMs,
        responseKind: taskDelivery === 'blocked' ? 'final' : 'auxiliary', deliveryKind: 'current_session_send',
        taskDelivery, previewText: taskDelivery === 'blocked' ? '新 attempt 仍缺权限' : '权限已补',
      });
      await observed('om_block_1', 'blocked', 1, at);
      await observed('om_result_1', 'result', 1, at + 1);
      await observed('om_block_2', 'blocked', 2, at + 2);
      ds.agentAttention = {
        kind: 'blocked', reason: '新 attempt 仍缺权限', at: at + 2,
        source: 'agent', turnId, dispatchAttempt: 2,
      };
      await observed('om_result_1_replay', 'result', 1, at + 3);
      expect(ds.agentAttention).toMatchObject({ turnId, dispatchAttempt: 2 });
      await observed('om_result_2', 'result', 2, at + 4);
      expect(ds.agentAttention).toBeUndefined();
    } finally {
      vi.mocked(getSession).mockReturnValue(undefined);
    }
  });

  it('a delivered newer attempt clears the same turn older live hand', async () => {
    vi.mocked(getSession).mockReturnValue({ status: 'active' } as any);
    try {
      const ds = makeDs();
      const turnId = 'om_turn_attempt_delivered';
      bindLarkTurn(ds, turnId);
      await new TurnSendLedger(dataDir).execute(
        { larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId, dispatchAttempt: 2 },
        'final', 'new attempt answer', async () => 'om_final_attempt_2',
      );
      __testOnly_setupWorkerHandlers(ds, ds.worker as any);
      await deliver(ds, {
        type: 'explicit_reply_observed', turnId, messageId: 'om_block_attempt_1', dispatchAttempt: 1,
        responseKind: 'final', deliveryKind: 'current_session_send', taskDelivery: 'blocked', sentAtMs: Date.now(),
      });
      ds.agentAttention = {
        kind: 'blocked', reason: '旧 attempt 缺权限', at: Date.now(), source: 'agent', turnId, dispatchAttempt: 1,
      };
      await deliver(ds, {
        type: 'explicit_reply_observed', turnId, messageId: 'om_final_attempt_2', dispatchAttempt: 2,
        responseKind: 'final', deliveryKind: 'current_session_send', terminalCarrier: 'standard_reply_card',
      });
      await deliver(ds, terminalMsg(turnId, { dispatchAttempt: 2 }));
      await settle(ds);
      await vi.waitFor(() => expect(ds.session.lastTurn).toMatchObject({ dispatchAttempt: 2, outcome: 'delivered' }));
      expect(ds.agentAttention).toBeUndefined();
    } finally {
      vi.mocked(getSession).mockReturnValue(undefined);
    }
  });

  it('broadcasts a committed recap revocation through the active-session registry', () => {
    const target = makeDs();
    (target.worker as any).connected = true;
    const otherBot = makeDs();
    otherBot.larkAppId = 'app_other';
    (otherBot.worker as any).connected = true;
    setActiveSessionsRegistry(new Map([['target', target], ['other', otherBot]]));
    try {
      notifyAwaySummaryFocusRevoked('app_test');
      expect((target.worker as any).send).toHaveBeenCalledWith({ type: 'away_summary_focus_cancel' });
      expect((otherBot.worker as any).send).not.toHaveBeenCalled();
    } finally {
      setActiveSessionsRegistry(undefined);
    }
  });

  /** A Claude Code session as the daemon runs it: ordinary-turn recovery is
   * attached and tracks every admitted turn (recordAdmittedOrdinaryUserTurn). */
  function claudeSessionTrackingTurn(turnId: string, override: Record<string, unknown> = {}): DaemonSession {
    Object.assign(botConfig, { cliId: 'claude-code', replyCardNextStep: true, replyCardRecap: true, ...override });
    const ds = makeDs();
    ds.session.cliId = 'claude-code';
    ds.workingDir = '/work/app';
    bindLarkTurn(ds, turnId);
    expect(ensureOrdinaryTurnRecoveryAttached(ds)).toBe(true);
    expect(beginOrdinaryTurnRecovery(ds.session, turnId)?.currentTurnId).toBe(turnId);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    return ds;
  }

  it('puts the receipt, the 下一步 row and the 本轮回顾 panel on a Claude reply card while recovery tracks the turn', async () => {
    const turnId = 'om_turn_claude_tracked';
    const ds = claudeSessionTrackingTurn(turnId);
    try {
      (ds.worker as any).emit('message', {
        type: 'explicit_reply_observed', turnId, messageId: 'om_claude_answer',
        responseKind: 'final', terminalCarrier: 'standard_reply_card',
      } satisfies WorkerToDaemon);
      await deliver(ds, terminalMsg(turnId));
      await settle(ds);
      // The ordinary recovery claims this completed terminal for its own
      // bookkeeping; the reply card still gets its footer receipt.
      expect(patchCardStreamElement).toHaveBeenCalledWith(
        'app_test', 'card_answer', 'botmux_reply_footer',
        { content: 'brand terminal:completed' }, 1, expect.any(String), 'om_claude_answer',
      );
      await deliver(ds, { type: 'prompt_suggestion', text: '好，复核完直接推', turnId });
      await deliver(ds, { type: 'cli_recap', text: AWAY_SUMMARY, turnId });
      await nextStepIdle(ds);
      await recapIdle(ds);
      const inserted = vi.mocked(insertCardElements).mock.calls.map(call => (call[3][0] as any).element_id);
      expect(inserted.sort()).toEqual(['botmux_next_step', 'botmux_turn_recap']);
      expect(vi.mocked(insertCardElements).mock.calls.every(call => call[6] === 'om_claude_answer')).toBe(true);
    } finally {
      disposeOrdinaryTurnRecovery(ds.session);
    }
  });

  it('leaves a failed Claude turn to the recovery: no failure card of its own, no receipt, no rows', async () => {
    const turnId = 'om_turn_claude_failed';
    const ds = claudeSessionTrackingTurn(turnId);
    try {
      await deliver(ds, terminalMsg(turnId, { status: 'failed', errorCode: 'provider_rate_limited', retryable: true }));
      await settle(ds);
      // The recovery presents this failure itself (its notice / continuation).
      expect(buildTurnFailedCard).not.toHaveBeenCalled();
      expect(patchCardStreamElement).not.toHaveBeenCalled();
      expect(buildTurnTerminalReceiptCard).not.toHaveBeenCalled();
      expect(insertCardElements).not.toHaveBeenCalled();
    } finally {
      disposeOrdinaryTurnRecovery(ds.session);
    }
  });

  it('puts the 下一步 row and 本轮回顾 panel on a zero-injection session\'s own final card, without a receipt', async () => {
    const turnId = 'om_turn_zero_prompt';
    const ds = claudeSessionTrackingTurn(turnId, { promptInjection: 'none' });
    ds.session.promptInjection = 'none';
    try {
      sessionReplyMock.mockResolvedValueOnce('om_bridge_final' as any);
      // The worker queues the transcript final before its terminal.
      (ds.worker as any).emit('message', {
        type: 'final_output', sessionId: 'sid-terminal-receipt', content: '已在 notes.md 末尾加了一行',
        lastUuid: 'uuid-zero-prompt-final', turnId,
      } satisfies WorkerToDaemon);
      (ds.worker as any).emit('message', terminalMsg(turnId));
      await settle(ds);
      await deliver(ds, { type: 'prompt_suggestion', text: '提交这个改动', turnId });
      await deliver(ds, { type: 'cli_recap', text: AWAY_SUMMARY, turnId });
      await nextStepIdle(ds);
      await recapIdle(ds);
      expect(sessionReplyMock).toHaveBeenCalledTimes(1);
      const inserted = vi.mocked(insertCardElements).mock.calls;
      expect(inserted.map(call => (call[3][0] as any).element_id).sort()).toEqual(['botmux_next_step', 'botmux_turn_recap']);
      expect(inserted.every(call => call[6] === 'om_bridge_final')).toBe(true);
      expect(JSON.stringify(inserted.find(call => (call[3][0] as any).element_id === 'botmux_next_step')![3][0])).toContain('提交这个改动');
      // Transcript delivery keeps its receipt-free contract.
      expect(patchCardStreamElement).not.toHaveBeenCalled();
      expect(buildTurnTerminalReceiptCard).not.toHaveBeenCalled();
    } finally {
      disposeOrdinaryTurnRecovery(ds.session);
    }
  });

  it.each(['progress', 'auxiliary'] as const)(
    'does not promote an explicit %s card to completed',
    async responseKind => {
      const ds = makeDs();
      bindLarkTurn(ds, `om_turn_${responseKind}`);
      __testOnly_setupWorkerHandlers(ds, ds.worker as any);

      await deliver(ds, {
        type: 'explicit_reply_observed',
        turnId: `om_turn_${responseKind}`,
        messageId: `om_${responseKind}_card`,
        responseKind,
        terminalCarrier: 'standard_reply_card',
      }, terminalMsg(`om_turn_${responseKind}`, {
        outputDisposition: 'nothing_to_send',
      }));
      await settle(ds);

      expect(patchCardStreamElement).not.toHaveBeenCalled();
      expect(buildTurnTerminalReceiptCard).not.toHaveBeenCalled();
      expect(sessionReplyMock).not.toHaveBeenCalled();
      expect(ds.terminalReceiptTurnIds?.has(`om_turn_${responseKind}`)).not.toBe(true);
    },
  );

  it.each(['progress', 'auxiliary'] as const)(
    'keeps the explicit final carrier when a later %s send is observed',
    async responseKind => {
      const ds = makeDs();
      bindLarkTurn(ds, `om_turn_final_then_${responseKind}`);
      __testOnly_setupWorkerHandlers(ds, ds.worker as any);

      (ds.worker as any).emit('message', {
        type: 'explicit_reply_observed',
        turnId: `om_turn_final_then_${responseKind}`,
        messageId: 'om_final_card',
        responseKind: 'final',
        terminalCarrier: 'standard_reply_card',
      } satisfies WorkerToDaemon);
      (ds.worker as any).emit('message', {
        type: 'explicit_reply_observed',
        turnId: `om_turn_final_then_${responseKind}`,
        messageId: `om_later_${responseKind}_card`,
        responseKind,
        terminalCarrier: 'standard_reply_card',
      } satisfies WorkerToDaemon);
      (ds.worker as any).emit('message', terminalMsg(`om_turn_final_then_${responseKind}`));

      await vi.waitFor(() => expect(patchCardStreamElement).toHaveBeenCalled());
      expect(getMessageDetail).toHaveBeenCalledWith(
        'app_test',
        'om_final_card',
        { userCardContent: true },
      );
      expect(getMessageDetail).not.toHaveBeenCalledWith(
        'app_test',
        `om_later_${responseKind}_card`,
        expect.anything(),
      );
    },
  );

  it('promotes a later explicit final over an earlier progress carrier', async () => {
    const ds = makeDs();
    bindLarkTurn(ds, 'om_turn_progress_then_final');
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', {
      type: 'explicit_reply_observed',
      turnId: 'om_turn_progress_then_final',
      messageId: 'om_progress_card',
      responseKind: 'progress',
      terminalCarrier: 'standard_reply_card',
    } satisfies WorkerToDaemon);
    (ds.worker as any).emit('message', {
      type: 'explicit_reply_observed',
      turnId: 'om_turn_progress_then_final',
      messageId: 'om_final_card',
      responseKind: 'final',
      terminalCarrier: 'standard_reply_card',
    } satisfies WorkerToDaemon);
    (ds.worker as any).emit('message', terminalMsg('om_turn_progress_then_final'));

    await vi.waitFor(() => expect(patchCardStreamElement).toHaveBeenCalled());
    expect(getMessageDetail).toHaveBeenCalledWith(
      'app_test',
      'om_final_card',
      { userCardContent: true },
    );
    expect(getMessageDetail).not.toHaveBeenCalledWith(
      'app_test',
      'om_progress_card',
      expect.anything(),
    );
  });

  it('patches the fallback final card when progress preceded it and the terminal arrives in flight', async () => {
    const ds = makeDs();
    const turnId = 'om_turn_progress_then_fallback';
    bindLarkTurn(ds, turnId);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', {
      type: 'explicit_reply_observed',
      turnId,
      messageId: 'om_progress_card',
      responseKind: 'progress',
      terminalCarrier: 'standard_reply_card',
    } satisfies WorkerToDaemon);

    // Hold the transcript fallback delivery AFTER its in-flight registration
    // but before the Lark round-trip resolves: the fallback final's carrier is
    // recorded only once this resolves — the exact ordered-IPC window in which
    // the worker's back-to-back turn_terminal reaches the daemon.
    let releaseDelivery: ((messageId: string) => void) | undefined;
    sessionReplyMock.mockImplementationOnce(
      () => new Promise<string>(resolve => { releaseDelivery = resolve; }) as any,
    );
    (ds.worker as any).emit('message', {
      type: 'final_output',
      sessionId: 'sid-terminal-receipt',
      content: '最终答复正文',
      lastUuid: 'uuid-fallback-final',
      turnId,
    } satisfies WorkerToDaemon);
    (ds.worker as any).emit('message', terminalMsg(turnId));

    // The card render has an async lead-in; wait until the send actually
    // starts (the Promise executor assigns releaseDelivery synchronously),
    // not just for the in-flight drain registration.
    await vi.waitFor(() => expect(sessionReplyMock).toHaveBeenCalledTimes(1));
    expect(
      ds.finalOutputDeliveriesByTurn?.get(turnId)?.size ?? 0,
    ).toBeGreaterThanOrEqual(1);
    // While the fallback final is still in flight the interim card is not
    // promoted and no independent strip is posted.
    expect(patchCardStreamElement).not.toHaveBeenCalled();
    expect(buildTurnTerminalReceiptCard).not.toHaveBeenCalled();
    expect(getMessageDetail).not.toHaveBeenCalled();
    expect(ds.terminalReceiptTurnIds?.has(turnId)).not.toBe(true);

    releaseDelivery!('om_fallback_final_card');

    await vi.waitFor(() => expect(patchCardStreamElement).toHaveBeenCalledWith(
      'app_test', 'card_answer', 'botmux_reply_footer',
      { content: 'brand terminal:completed' }, 1,
      expect.stringMatching(/^trf_[0-9a-f]{47}$/), 'om_fallback_final_card',
    ));
    // The interim progress card is never patched, and the sole sessionReply
    // call is the fallback card delivery itself — no independent strip.
    expect(getMessageDetail).not.toHaveBeenCalledWith(
      'app_test', 'om_progress_card', expect.anything(),
    );
    expect(sessionReplyMock).toHaveBeenCalledTimes(1);
    expect(buildTurnTerminalReceiptCard).not.toHaveBeenCalled();
    // The claim is taken only after the drain, once the final has landed.
    expect(ds.terminalReceiptTurnIds?.has(turnId)).toBe(true);
  });

  it('does not patch a deferred fallback final while background tasks run', async () => {
    const ds = makeDs();
    const turnId = 'om_turn_background_progress_then_fallback';
    bindLarkTurn(ds, turnId);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    (ds.worker as any).emit('message', {
      type: 'explicit_reply_observed', turnId, messageId: 'om_progress_card',
      responseKind: 'progress', terminalCarrier: 'standard_reply_card',
    } satisfies WorkerToDaemon);
    let releaseDelivery: ((messageId: string) => void) | undefined;
    sessionReplyMock.mockImplementationOnce(
      () => new Promise<string>(resolve => { releaseDelivery = resolve; }) as any,
    );
    (ds.worker as any).emit('message', {
      type: 'final_output', sessionId: 'sid-terminal-receipt', content: '最终答复正文',
      lastUuid: 'uuid-fallback-final', turnId,
    } satisfies WorkerToDaemon);
    (ds.worker as any).emit('message', terminalMsg(turnId, { backgroundTasks: 1 }));
    await vi.waitFor(() => expect(sessionReplyMock).toHaveBeenCalledTimes(1));
    releaseDelivery!('om_fallback_final_card');
    await settle(ds);
    expect(patchCardStreamElement).not.toHaveBeenCalled();
    expect(buildTurnTerminalReceiptCard).not.toHaveBeenCalled();
    expect(ds.terminalReceiptTurnIds?.has(turnId)).not.toBe(true);
  });

  it('still places the next-step row and recap panel on the final card while background tasks run', async () => {
    Object.assign(botConfig, { replyCardNextStep: true, replyCardRecap: true });
    const ds = makeDs();
    const turnId = 'om_turn_background_rows_immediate';
    bindLarkTurn(ds, turnId);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    (ds.worker as any).emit('message', {
      type: 'explicit_reply_observed', turnId, messageId: 'om_answer_card',
      responseKind: 'final', terminalCarrier: 'standard_reply_card',
    } satisfies WorkerToDaemon);
    await deliver(ds, terminalMsg(turnId, { backgroundTasks: 1 }));
    await settle(ds);
    // The completion footer and strip stay suppressed...
    expect(patchCardStreamElement).not.toHaveBeenCalled();
    expect(buildTurnTerminalReceiptCard).not.toHaveBeenCalled();
    // ...but the opt-in rows still land on the settled final reply card.
    await deliver(ds, { type: 'prompt_suggestion', text: 'CI 绿了就合', turnId });
    await deliver(ds, { type: 'cli_recap', text: AWAY_SUMMARY, turnId });
    await nextStepIdle(ds);
    await recapIdle(ds);
    const inserted = vi.mocked(insertCardElements).mock.calls;
    expect(inserted.map(call => (call[3][0] as any).element_id).sort())
      .toEqual(['botmux_next_step', 'botmux_turn_recap']);
    expect(inserted.every(call => call[6] === 'om_answer_card')).toBe(true);
  });

  it('places the next-step row on a fallback final card that lands while background tasks run', async () => {
    Object.assign(botConfig, { replyCardNextStep: true });
    const ds = makeDs();
    const turnId = 'om_turn_background_rows_deferred';
    bindLarkTurn(ds, turnId);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    (ds.worker as any).emit('message', {
      type: 'explicit_reply_observed', turnId, messageId: 'om_progress_card',
      responseKind: 'progress', terminalCarrier: 'standard_reply_card',
    } satisfies WorkerToDaemon);
    let releaseDelivery: ((messageId: string) => void) | undefined;
    sessionReplyMock.mockImplementationOnce(
      () => new Promise<string>(resolve => { releaseDelivery = resolve; }) as any,
    );
    (ds.worker as any).emit('message', {
      type: 'final_output', sessionId: 'sid-terminal-receipt', content: '最终答复正文',
      lastUuid: 'uuid-fallback-final-rows', turnId,
    } satisfies WorkerToDaemon);
    (ds.worker as any).emit('message', terminalMsg(turnId, { backgroundTasks: 1 }));
    await vi.waitFor(() => expect(sessionReplyMock).toHaveBeenCalledTimes(1));
    releaseDelivery!('om_fallback_final_card');
    await settle(ds);
    expect(patchCardStreamElement).not.toHaveBeenCalled();
    expect(buildTurnTerminalReceiptCard).not.toHaveBeenCalled();
    await deliver(ds, { type: 'prompt_suggestion', text: '继续跑测试', turnId });
    await nextStepIdle(ds);
    const inserted = vi.mocked(insertCardElements).mock.calls;
    expect(inserted).toHaveLength(1);
    expect((inserted[0][3][0] as any).element_id).toBe('botmux_next_step');
    expect(inserted[0][6]).toBe('om_fallback_final_card');
  });

  it.each(['progress', 'auxiliary'] as const)(
    'keeps an interim-only %s turn footerless when no fallback final lands',
    async responseKind => {
      const ds = makeDs();
      const turnId = `om_turn_${responseKind}_no_fallback`;
      bindLarkTurn(ds, turnId);
      __testOnly_setupWorkerHandlers(ds, ds.worker as any);

      // A bare completed terminal (no final_output and no nothing-to-send
      // flag, e.g. the RPC hydration window) must not promote the interim card.
      await deliver(ds, {
        type: 'explicit_reply_observed',
        turnId,
        messageId: `om_${responseKind}_card`,
        responseKind,
        terminalCarrier: 'standard_reply_card',
      }, terminalMsg(turnId));
      await settle(ds);

      expect(patchCardStreamElement).not.toHaveBeenCalled();
      expect(buildTurnTerminalReceiptCard).not.toHaveBeenCalled();
      expect(sessionReplyMock).not.toHaveBeenCalled();
      expect(ds.terminalReceiptTurnIds?.has(turnId)).not.toBe(true);
    },
  );

  it('treats a suppression sentinel as completed when an explicit body was sent', async () => {
    const ds = makeDs();
    bindLarkTurn(ds, 'om_turn_explicit_then_sentinel');
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', {
      type: 'explicit_reply_observed',
      turnId: 'om_turn_explicit_then_sentinel',
      messageId: 'om_answer_card',
      responseKind: 'final',
      terminalCarrier: 'standard_reply_card',
    } satisfies WorkerToDaemon);
    (ds.worker as any).emit('message', terminalMsg('om_turn_explicit_then_sentinel', {
      outputDisposition: 'nothing_to_send',
    }));

    await vi.waitFor(() => expect(patchCardStreamElement).toHaveBeenCalledWith(
      'app_test', 'card_answer', 'botmux_reply_footer',
      { content: 'brand terminal:completed' }, 1,
      expect.stringMatching(/^trf_[0-9a-f]{47}$/), 'om_answer_card',
    ));
    // A message read is a normalized representation, not a lossless update payload.
    expect(updateMessage).not.toHaveBeenCalled();
    expect(ds.silentIdleTurnId).toBeUndefined();
    expect(buildTurnTerminalReceiptCard).not.toHaveBeenCalled();
    expect(sessionReplyMock).not.toHaveBeenCalled();
  });

  it('appends the strip when the last carrier is not patchable', async () => {
    const ds = makeDs();
    bindLarkTurn(ds, 'om_turn_file');
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', {
      type: 'explicit_reply_observed',
      turnId: 'om_turn_file',
      messageId: 'om_file',
      responseKind: 'final',
      terminalCarrier: 'non_patchable',
    } satisfies WorkerToDaemon);
    (ds.worker as any).emit('message', terminalMsg('om_turn_file'));

    await vi.waitFor(() => expect(sessionReplyMock).toHaveBeenCalledTimes(1));
    expect(updateMessage).not.toHaveBeenCalledWith('app_test', 'om_file', expect.anything());
  });

  it('does not PATCH a claimed card outside the session chat', async () => {
    const ds = makeDs();
    bindLarkTurn(ds, 'om_turn_cross_chat');
    vi.mocked(getMessageDetail).mockResolvedValueOnce({
      items: [{ chat_id: 'oc_other', msg_type: 'interactive', body: {
        content: JSON.stringify({ schema: '2.0', body: { elements: [] } }),
      } }],
    });
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', {
      type: 'explicit_reply_observed',
      turnId: 'om_turn_cross_chat',
      messageId: 'om_other_chat_card',
      terminalCarrier: 'standard_reply_card',
    } satisfies WorkerToDaemon);
    (ds.worker as any).emit('message', terminalMsg('om_turn_cross_chat'));

    await vi.waitFor(() => expect(sessionReplyMock).toHaveBeenCalledTimes(1));
    expect(updateMessage).not.toHaveBeenCalledWith('app_test', 'om_other_chat_card', expect.anything());
  });

  it('falls back without rewriting the answer when the footer is missing', async () => {
    const ds = makeDs();
    bindLarkTurn(ds, 'om_turn_no_footer');
    vi.mocked(getMessageDetail).mockResolvedValueOnce({
      items: [{ chat_id: 'oc_chat', msg_type: 'interactive', body: {
        content: JSON.stringify({ schema: '2.0', body: { elements: [] } }),
      } }],
    });
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    (ds.worker as any).emit('message', {
      type: 'explicit_reply_observed', turnId: 'om_turn_no_footer',
      messageId: 'om_answer', terminalCarrier: 'standard_reply_card',
    } satisfies WorkerToDaemon);
    (ds.worker as any).emit('message', terminalMsg('om_turn_no_footer'));
    await vi.waitFor(() => expect(sessionReplyMock).toHaveBeenCalledTimes(1));
    expect(resolveCardKitId).not.toHaveBeenCalled();
    expect(patchCardStreamElement).not.toHaveBeenCalled();
    expect(updateMessage).not.toHaveBeenCalled();
  });

  it('retries one stable footer operation then falls back without replacing the body', async () => {
    const ds = makeDs();
    bindLarkTurn(ds, 'om_turn_patch_failure');
    vi.mocked(patchCardStreamElement)
      .mockRejectedValueOnce(new Error('CardKit unavailable'))
      .mockRejectedValueOnce(new Error('CardKit unavailable'))
      .mockRejectedValueOnce(new Error('CardKit unavailable'));
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    (ds.worker as any).emit('message', {
      type: 'explicit_reply_observed', turnId: 'om_turn_patch_failure',
      messageId: 'om_answer', terminalCarrier: 'standard_reply_card',
    } satisfies WorkerToDaemon);
    (ds.worker as any).emit('message', terminalMsg('om_turn_patch_failure'));
    // Use the production backoff (0/1/5s) with real timers, like the transport
    // retry case below: fake timers do not drive Bun's async continuations the
    // same way as vitest's, so advancing them never fires the retries.
    await vi.waitFor(() => expect(patchCardStreamElement).toHaveBeenCalledTimes(3), {
      timeout: 8_000,
      interval: 50,
    });
    const calls = vi.mocked(patchCardStreamElement).mock.calls;
    expect(calls[1]).toEqual(calls[0]);
    expect(calls[2]).toEqual(calls[0]);
    await vi.waitFor(() => expect(sessionReplyMock).toHaveBeenCalledTimes(1), {
      timeout: 2_000,
      interval: 20,
    });
    expect(updateMessage).not.toHaveBeenCalled();
  });

  it('uses only the streaming card when the turn produced no visible body', async () => {
    const ds = makeDs();
    ds.workerReady = true;
    ds.streamCardId = 'om_stream';
    ds.lastScreenStatus = 'idle';
    bindLarkTurn(ds, 'om_turn_silent_stream');
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', terminalMsg('om_turn_silent_stream', {
      outputDisposition: 'nothing_to_send',
    }));

    await vi.waitFor(() => expect(updateMessage).toHaveBeenCalledWith('app_test', 'om_stream', '{}', expect.objectContaining({ beforeWrite: expect.any(Function) })));
    expect(ds.silentIdleTurnId).toBe('om_turn_silent_stream');
    expect(sessionReplyMock).not.toHaveBeenCalled();
  });

  it('turn ending with nothing_to_send posts the compact silent strip, not the legacy text receipt', async () => {
    const ds = makeDs();
    bindLarkTurn(ds, 'om_turn_silent');
    recordTurnExplicitMention(ds, 'om_turn_silent', true);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', terminalMsg('om_turn_silent', {
      outputDisposition: 'nothing_to_send',
    }));

    await vi.waitFor(() => expect(sessionReplyMock).toHaveBeenCalledTimes(1));
    expect(buildTurnTerminalReceiptCard).toHaveBeenCalledWith('silent', expect.anything());
    expect(sessionReplyMock.mock.calls[0]?.[2]).toBe('interactive');
  });

  it('keeps an internal cross-chat peer-bot completion silent', async () => {
    botConfig.disableStreamingCard = true;
    const ds = makeDs();
    const turnId = 'om_peer_internal_completion';
    bindMention(ds, turnId, true);
    ds.session.turnReplyContexts![turnId] = {
      ...ds.session.turnReplyContexts![turnId],
      crossChatOrigin: {
        sourceChatId: ds.chatId,
        followedChatId: 'oc_work_group',
        followedRootMessageId: 'om_work_root',
      },
    };
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    await deliver(ds, terminalMsg(turnId, { outputDisposition: 'nothing_to_send' }));
    await settle(ds);

    expect(sessionReplyMock).not.toHaveBeenCalled();
    expect(buildTurnTerminalReceiptCard).not.toHaveBeenCalled();
    expect(ds.silentIdleTurnId).toBeUndefined();
  });

  it('suppresses a silent receipt when a final already landed at the same position', async () => {
    botConfig.disableStreamingCard = true;
    const ds = makeDs();
    const turnId = 'om_peer_duplicate_delivered';
    const arrivedAt = Date.now() - 60_000;
    bindMention(ds, turnId, true);
    ds.session.replyTargets = {
      ...(ds.session.replyTargets ?? {}),
      [turnId]: { updatedAt: new Date(arrivedAt).toISOString() },
    };
    const ledger = new TurnSendLedger(dataDir);
    await ledger.execute({
      larkAppId: ds.larkAppId,
      sessionId: ds.session.sessionId,
      turnId: 'om_other_turn_final',
    }, 'final', 'already delivered at this position', async () => 'om_already_delivered', {
      sentAtMs: arrivedAt + 1_000,
      marker: {
        deliveryKind: 'current_session_send',
        responseKind: 'final',
        targetChatId: ds.chatId,
        targetRootMessageId: 'om_exact_root',
        targetSessionId: ds.session.sessionId,
        content: 'already delivered at this position',
      },
    });
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    await deliver(ds, terminalMsg(turnId, { outputDisposition: 'nothing_to_send' }));
    await settle(ds);

    expect(sessionReplyMock).not.toHaveBeenCalled();
    expect(buildTurnTerminalReceiptCard).not.toHaveBeenCalled();
    expect(ds.silentIdleTurnId).toBeUndefined();
  });

  it('withholds a silent strip when the answering final lands before its write boundary', async () => {
    // The synchronous decision can see no final yet; the drain/backoff window
    // lets a sibling final land first. The strip's beforeWrite must re-check
    // the durable ledger (mirroring the text-receipt path) and abort the write.
    const ds = makeDs();
    const turnId = 'om_peer_duplicate_strip_write_boundary';
    const root = 'om_exact_root_strip_race_5937';
    bindMention(ds, turnId, true);
    ds.session.turnReplyContexts![turnId]!.target = { mode: 'thread', rootMessageId: root };
    const arrivedAt = Date.now() - 60_000;
    ds.session.replyTargets = {
      ...(ds.session.replyTargets ?? {}),
      [turnId]: { updatedAt: new Date(arrivedAt).toISOString() },
    };
    // Keep this turn's drain pending until the sibling final is durable.
    const releaseDrain = beginFinalOutputDelivery(ds, turnId);
    let reachedActualWrite = false;
    sessionReplyMock.mockImplementation(async (...args: any[]) => {
      // The real sessionReply invokes beforeWrite immediately before the
      // Lark API call; a throw aborts the write.
      args[5]?.beforeWrite?.();
      reachedActualWrite = true;
      return 'om_strip';
    });
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    await deliver(ds, terminalMsg(turnId, { outputDisposition: 'nothing_to_send' }));
    const ledger = new TurnSendLedger(dataDir);
    await ledger.execute({
      larkAppId: ds.larkAppId,
      sessionId: ds.session.sessionId,
      turnId: 'om_other_turn_final_strip_race',
    }, 'final', 'already answered at this position', async () => 'om_late_strip_final', {
      sentAtMs: arrivedAt + 1_000,
      marker: {
        deliveryKind: 'current_session_send',
        responseKind: 'final',
        targetChatId: ds.chatId,
        targetRootMessageId: root,
        targetSessionId: ds.session.sessionId,
        content: 'already answered at this position',
      },
    });
    releaseDrain();
    await settle(ds);

    expect(reachedActualWrite).toBe(false);
  });

  it('patches a late own-final footer as completed rather than silent after the drain', async () => {
    const ds = makeDs();
    const turnId = 'om_footer_late_final_race_5937';
    const root = 'om_exact_root_footer_race_5937';
    bindMention(ds, turnId, true);
    ds.session.turnReplyContexts![turnId]!.target = { mode: 'thread', rootMessageId: root };
    // Hold the turn drain until the late final and its card carrier land.
    const releaseDrain = beginFinalOutputDelivery(ds, turnId);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    await deliver(ds, terminalMsg(turnId, { outputDisposition: 'nothing_to_send' }));

    const ledger = new TurnSendLedger(dataDir);
    await ledger.execute({
      larkAppId: ds.larkAppId,
      sessionId: ds.session.sessionId,
      turnId,
    }, 'final', 'late answer', async () => 'om_late_footer_card', {
      sentAtMs: Date.now(),
      marker: {
        deliveryKind: 'current_session_send',
        responseKind: 'final',
        targetChatId: ds.chatId,
        targetRootMessageId: root,
        targetSessionId: ds.session.sessionId,
        content: 'late answer',
      },
    });
    ds.turnTerminalCarriers ??= new Map();
    ds.turnTerminalCarriers.set(turnId, {
      kind: 'standard_reply_card',
      messageId: 'om_late_footer_card',
    } as any);

    releaseDrain();
    await settle(ds);

    await vi.waitFor(() => expect(patchCardStreamElement).toHaveBeenCalled());
    const contents = vi.mocked(patchCardStreamElement).mock.calls.map(call => (call[3] as { content?: string })?.content);
    expect(contents).toContain('brand terminal:completed');
    expect(contents).not.toContain('brand terminal:silent');
    expect(sessionReplyMock).not.toHaveBeenCalled();
    // Review probe: the footer and the idle-card state must not disagree.
    expect(ds.silentIdleTurnId).toBeUndefined();
  });

  it('re-checks a silent footer after the card reads and before its write', async () => {
    const ds = makeDs();
    const turnId = 'om_footer_write_boundary_race_5937';
    const root = 'om_exact_root_footer_write_boundary_5937';
    bindMention(ds, turnId, true);
    ds.session.turnReplyContexts![turnId]!.target = { mode: 'thread', rootMessageId: root };
    ds.streamCardId = 'om_stream_footer_write_boundary_repaint';
    ds.lastScreenStatus = 'idle';
    ds.workerReady = true;
    const releaseDrain = beginFinalOutputDelivery(ds, turnId);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    await deliver(ds, terminalMsg(turnId, { outputDisposition: 'nothing_to_send' }));
    ds.turnTerminalCarriers ??= new Map();
    ds.turnTerminalCarriers.set(turnId, {
      kind: 'standard_reply_card',
      messageId: 'om_footer_write_boundary_card',
    } as any);

    const ledger = new TurnSendLedger(dataDir);
    vi.mocked(resolveCardKitId).mockImplementationOnce(async () => {
      vi.mocked(updateMessage).mockClear();
      await ledger.execute({
        larkAppId: ds.larkAppId,
        sessionId: ds.session.sessionId,
        turnId,
      }, 'final', 'answer landed during footer read', async () => 'om_footer_write_boundary_card', {
        sentAtMs: Date.now(),
        marker: {
          deliveryKind: 'current_session_send',
          responseKind: 'final',
          targetChatId: ds.chatId,
          targetRootMessageId: root,
          targetSessionId: ds.session.sessionId,
          content: 'answer landed during footer read',
        },
      });
      return 'card_answer';
    });

    releaseDrain();
    await settle(ds);

    await vi.waitFor(() => expect(patchCardStreamElement).toHaveBeenCalled());
    const contents = vi.mocked(patchCardStreamElement).mock.calls.map(call => (call[3] as { content?: string })?.content);
    expect(contents).not.toContain('brand terminal:silent');
    expect(ds.silentIdleTurnId).toBeUndefined();
    expect(updateMessage).toHaveBeenCalledWith(
      'app_test',
      'om_stream_footer_write_boundary_repaint',
      '{}',
      expect.objectContaining({ beforeWrite: expect.any(Function) }),
    );
  });

  it('clears the silent idle label when a sibling final answers the position during the drain', async () => {
    const ds = makeDs();
    const turnId = 'om_idle_sibling_race_5937';
    const root = 'om_exact_root_idle_race_5937';
    bindMention(ds, turnId, true);
    ds.session.turnReplyContexts![turnId]!.target = { mode: 'thread', rootMessageId: root };
    const arrivedAt = Date.now() - 60_000;
    ds.session.replyTargets = {
      ...(ds.session.replyTargets ?? {}),
      [turnId]: { updatedAt: new Date(arrivedAt).toISOString() },
    };
    ds.streamCardId = 'om_stream_card_idle_race_5937';
    ds.lastScreenStatus = 'idle';
    const releaseDrain = beginFinalOutputDelivery(ds, turnId);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    await deliver(ds, terminalMsg(turnId, { outputDisposition: 'nothing_to_send' }));

    const ledger = new TurnSendLedger(dataDir);
    await ledger.execute({
      larkAppId: ds.larkAppId,
      sessionId: ds.session.sessionId,
      turnId: 'om_other_turn_idle_race',
    }, 'final', 'sibling answered', async () => 'om_idle_sibling_final', {
      sentAtMs: arrivedAt + 1_000,
      marker: {
        deliveryKind: 'current_session_send',
        responseKind: 'final',
        targetChatId: ds.chatId,
        targetRootMessageId: root,
        targetSessionId: ds.session.sessionId,
        content: 'sibling answered',
      },
    });
    releaseDrain();
    await settle(ds);

    expect(ds.silentIdleTurnId).toBeUndefined();
  });

  it('clears and repaints a stale silent idle label when an answered terminal is replayed', async () => {
    const ds = makeDs();
    ds.workerReady = true;
    ds.streamCardId = 'om_stream_idle_sibling_replay_probe';
    ds.lastScreenStatus = 'idle';
    const turnId = 'om_idle_sibling_replay_probe_5937';
    const root = 'om_exact_root_idle_replay_5937';
    const arrivedAt = Date.now() - 60_000;
    bindMention(ds, turnId, true);
    ds.session.turnReplyContexts![turnId]!.target = { mode: 'thread', rootMessageId: root };
    ds.session.replyTargets = {
      ...(ds.session.replyTargets ?? {}),
      [turnId]: { updatedAt: new Date(arrivedAt).toISOString() },
    };
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    const terminal = terminalMsg(turnId, { outputDisposition: 'nothing_to_send' });
    await deliver(ds, terminal);
    await settle(ds);
    expect(ds.silentIdleTurnId).toBe(turnId);

    const ledger = new TurnSendLedger(dataDir);
    await ledger.execute({
      larkAppId: ds.larkAppId,
      sessionId: ds.session.sessionId,
      turnId: 'om_other_turn_idle_replay',
    }, 'final', 'sibling answered before terminal replay', async () => 'om_idle_replay_final', {
      sentAtMs: arrivedAt + 1_000,
      marker: {
        deliveryKind: 'current_session_send',
        responseKind: 'final',
        targetChatId: ds.chatId,
        targetRootMessageId: root,
        targetSessionId: ds.session.sessionId,
        content: 'sibling answered before terminal replay',
      },
    });
    vi.mocked(updateMessage).mockClear();
    await deliver(ds, terminal);
    await settle(ds);

    expect(ds.silentIdleTurnId).toBeUndefined();
    expect(updateMessage).toHaveBeenCalledWith(
      'app_test',
      'om_stream_idle_sibling_replay_probe',
      '{}',
      expect.objectContaining({ beforeWrite: expect.any(Function) }),
    );
  });

  it('clears and repaints a stale silent idle label when an own-final terminal is replayed', async () => {
    const ds = makeDs();
    ds.workerReady = true;
    ds.streamCardId = 'om_stream_idle_own_replay_probe';
    ds.lastScreenStatus = 'idle';
    const turnId = 'om_idle_own_replay_probe_5937';
    bindMention(ds, turnId, true);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    const terminal = terminalMsg(turnId, { outputDisposition: 'nothing_to_send' });
    await deliver(ds, terminal);
    await settle(ds);
    expect(ds.silentIdleTurnId).toBe(turnId);

    const ledger = new TurnSendLedger(dataDir);
    await ledger.execute({
      larkAppId: ds.larkAppId,
      sessionId: ds.session.sessionId,
      turnId,
    }, 'final', 'own final before terminal replay', async () => 'om_idle_own_replay_final');
    vi.mocked(updateMessage).mockClear();
    await deliver(ds, terminal);
    await settle(ds);

    expect(ds.silentIdleTurnId).toBeUndefined();
    expect(updateMessage).toHaveBeenCalledWith(
      'app_test',
      'om_stream_idle_own_replay_probe',
      '{}',
      expect.objectContaining({ beforeWrite: expect.any(Function) }),
    );
  });

  it('fences a silent strip when the final lands inside the write boundary', async () => {
    const ds = makeDs();
    const turnId = 'om_strip_true_write_boundary_5937';
    const root = 'om_exact_root_strip_true_boundary_5937';
    bindMention(ds, turnId, true);
    ds.session.turnReplyContexts![turnId]!.target = { mode: 'thread', rootMessageId: root };
    let reachedActualWrite = false;
    const ledger = new TurnSendLedger(dataDir);
    sessionReplyMock.mockImplementation(async (...args: any[]) => {
      await ledger.execute({
        larkAppId: ds.larkAppId,
        sessionId: ds.session.sessionId,
        turnId,
      }, 'final', 'answer landed at the strip write boundary', async () => 'om_strip_true_boundary_final', {
        sentAtMs: Date.now(),
        marker: {
          deliveryKind: 'current_session_send',
          responseKind: 'final',
          targetChatId: ds.chatId,
          targetRootMessageId: root,
          targetSessionId: ds.session.sessionId,
          content: 'answer landed at the strip write boundary',
        },
      });
      args[5]?.beforeWrite?.();
      reachedActualWrite = true;
      return 'om_strip';
    });
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    await deliver(ds, terminalMsg(turnId, { outputDisposition: 'nothing_to_send' }));
    await settle(ds);

    expect(reachedActualWrite).toBe(false);
    expect(ds.silentIdleTurnId).toBeUndefined();
  });

  it('uses delivery time when a same-position final began before admission but landed after it', async () => {
    botConfig.disableStreamingCard = true;
    const ds = makeDs();
    const turnId = 'om_slow_final_delivery_5937';
    const root = 'om_exact_root_slow_delivery_5937';
    const arrivedAt = Date.now() - 60_000;
    bindMention(ds, turnId, true);
    ds.session.turnReplyContexts![turnId]!.target = { mode: 'thread', rootMessageId: root };
    ds.session.replyTargets = {
      ...(ds.session.replyTargets ?? {}),
      [turnId]: { updatedAt: new Date(arrivedAt).toISOString() },
    };
    const ledger = new TurnSendLedger(dataDir);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(arrivedAt + 5_000);
      await ledger.execute({
        larkAppId: ds.larkAppId,
        sessionId: ds.session.sessionId,
        turnId: 'om_slow_dispatch_other_turn',
      }, 'final', 'slow dispatch final', async () => 'om_slow_dispatch_final', {
        sentAtMs: arrivedAt - 5_000,
        marker: {
          deliveryKind: 'current_session_send',
          responseKind: 'final',
          targetChatId: ds.chatId,
          targetRootMessageId: root,
          targetSessionId: ds.session.sessionId,
          content: 'slow dispatch final',
        },
      });
    } finally {
      vi.useRealTimers();
    }
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    await deliver(ds, terminalMsg(turnId, { outputDisposition: 'nothing_to_send' }));
    await settle(ds);

    expect(sessionReplyMock).not.toHaveBeenCalled();
  });

  it('still suppresses an answered bot turn after its reply-target timestamp is pruned', async () => {
    botConfig.disableStreamingCard = true;
    const ds = makeDs();
    const turnId = 'om_pruned_reply_target_5937';
    const root = 'om_exact_root_pruned_target_5937';
    const arrivedAt = Date.now() - 60_000;
    bindMention(ds, turnId, true);
    ds.session.turnReplyContexts![turnId]!.target = { mode: 'thread', rootMessageId: root };
    const targets: NonNullable<typeof ds.session.replyTargets> = {
      [turnId]: { updatedAt: new Date(arrivedAt).toISOString() },
    };
    for (let i = 0; i <= REPLY_TARGETS_MAX; i += 1) {
      targets[`om_newer_prune_${i}`] = { updatedAt: new Date(arrivedAt + 2_000 + i).toISOString() };
    }
    ds.session.replyTargetsPrunedThrough = pruneReplyTargets(targets, undefined);
    ds.session.replyTargets = targets;
    expect(ds.session.replyTargets[turnId]).toBeUndefined();

    const ledger = new TurnSendLedger(dataDir);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(arrivedAt + 1_000);
      await ledger.execute({
        larkAppId: ds.larkAppId,
        sessionId: ds.session.sessionId,
        turnId: 'om_final_for_pruned_target',
      }, 'final', 'answer for pruned target turn', async () => 'om_pruned_target_final', {
        sentAtMs: arrivedAt + 500,
        marker: {
          deliveryKind: 'current_session_send',
          responseKind: 'final',
          targetChatId: ds.chatId,
          targetRootMessageId: root,
          targetSessionId: ds.session.sessionId,
          content: 'answer for pruned target turn',
        },
      });
    } finally {
      vi.useRealTimers();
    }
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    await deliver(ds, terminalMsg(turnId, { outputDisposition: 'nothing_to_send' }));
    await settle(ds);

    expect(sessionReplyMock).not.toHaveBeenCalled();
  });

  it('does not treat a markerless scheduled progress receipt as a plain-chat answer', async () => {
    botConfig.disableStreamingCard = true;
    // This file shares one ledger directory across cases; a plain-position match
    // is sensitive to rootless finals written by earlier cases, so isolate it.
    rmSync(join(dataDir, 'turn-send-ledger'), { recursive: true, force: true });
    const ds = makeDs();
    ds.scope = 'chat';
    const turnId = 'om_plain_bot_turn_after_scheduled_progress';
    const arrivedAt = Date.now() - 60_000;
    bindMention(ds, turnId, true);
    ds.session.turnReplyContexts![turnId]!.target = { mode: 'plain', chatId: ds.chatId };
    ds.session.replyTargets = {
      ...(ds.session.replyTargets ?? {}),
      [turnId]: { updatedAt: new Date(arrivedAt).toISOString() },
    };
    const ledger = new TurnSendLedger(dataDir);
    // This is the production shape from sendScheduledResult: ledger kind final
    // is the per-target receipt mechanism even for progress, with no marker.
    await ledger.execute({
      larkAppId: ds.larkAppId,
      sessionId: ds.session.sessionId,
      turnId: 'schedule-result:scheduled-task:user-ou_other:progress:content',
    }, 'final', JSON.stringify(['scheduled:task', 'text', 'unrelated DM progress', { kind: 'user', id: 'ou_other' }]),
    async () => 'om_unrelated_dm_progress', { sentAtMs: arrivedAt + 1_000 });
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    await deliver(ds, terminalMsg(turnId, { outputDisposition: 'nothing_to_send' }));
    await settle(ds);

    expect(sessionReplyMock).toHaveBeenCalledTimes(1);
  });

  it('does not let a top-level final answer a native-topic plain-target turn', async () => {
    botConfig.disableStreamingCard = true;
    const ds = makeDs();
    ds.scope = 'chat';
    const turnId = 'om_native_topic_seed_turn_5937';
    const arrivedAt = Date.now() - 60_000;
    bindMention(ds, turnId, true);
    ds.session.turnReplyContexts![turnId]!.target = { mode: 'plain', chatId: ds.chatId };
    ds.session.turnReplyContexts![turnId]!.inThread = true;
    ds.session.replyTargets = {
      ...(ds.session.replyTargets ?? {}),
      [turnId]: { updatedAt: new Date(arrivedAt).toISOString() },
    };
    const ledger = new TurnSendLedger(dataDir);
    await ledger.execute({
      larkAppId: ds.larkAppId,
      sessionId: ds.session.sessionId,
      turnId: 'om_unrelated_top_level_turn',
    }, 'final', 'unrelated top-level final', async () => 'om_unrelated_top_level_final', {
      sentAtMs: arrivedAt + 1_000,
      marker: {
        deliveryKind: 'current_session_send',
        responseKind: 'final',
        targetChatId: ds.chatId,
        targetSessionId: ds.session.sessionId,
        content: 'unrelated top-level final',
      },
    });
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    await deliver(ds, terminalMsg(turnId, { outputDisposition: 'nothing_to_send' }));
    await settle(ds);

    expect(sessionReplyMock).toHaveBeenCalledTimes(1);
  });

  it('does not borrow the current session anchor for an old native-topic turn', async () => {
    botConfig.disableStreamingCard = true;
    rmSync(join(dataDir, 'turn-send-ledger'), { recursive: true, force: true });
    const ds = makeDs();
    ds.scope = 'chat';
    const turnId = 'om_old_native_topic_turn_5937';
    const arrivedAt = Date.now() - 60_000;
    bindMention(ds, turnId, true);
    ds.session.turnReplyContexts![turnId]!.target = { mode: 'plain', chatId: ds.chatId };
    ds.session.turnReplyContexts![turnId]!.inThread = true;
    ds.session.replyTargets = {
      ...(ds.session.replyTargets ?? {}),
      [turnId]: { updatedAt: new Date(arrivedAt).toISOString() },
    };
    const ledger = new TurnSendLedger(dataDir);
    await ledger.execute({
      larkAppId: ds.larkAppId,
      sessionId: ds.session.sessionId,
      turnId: 'om_final_at_current_session_anchor',
    }, 'final', 'answer at a different session anchor', async () => 'om_current_anchor_final', {
      sentAtMs: arrivedAt + 1_000,
      marker: {
        deliveryKind: 'current_session_send',
        responseKind: 'final',
        targetChatId: ds.chatId,
        targetRootMessageId: ds.session.rootMessageId,
        targetSessionId: ds.session.sessionId,
        content: 'answer at a different session anchor',
      },
    });
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    await deliver(ds, terminalMsg(turnId, { outputDisposition: 'nothing_to_send' }));
    await settle(ds);

    expect(sessionReplyMock).toHaveBeenCalledTimes(1);
  });

  it('treats an exact delivered final as an answer instead of a silent turn', async () => {
    botConfig.disableStreamingCard = true;
    const ds = makeDs();
    const turnId = 'om_turn_exact_final_already_delivered';
    bindMention(ds, turnId, true);
    const ledger = new TurnSendLedger(dataDir);
    await ledger.execute({
      larkAppId: ds.larkAppId,
      sessionId: ds.session.sessionId,
      turnId,
    }, 'final', 'exact final already delivered', async () => 'om_exact_final', {
      sentAtMs: Date.now(),
      marker: {
        deliveryKind: 'current_session_send',
        responseKind: 'final',
        targetChatId: ds.chatId,
        targetRootMessageId: 'om_exact_root',
        targetSessionId: ds.session.sessionId,
        content: 'exact final already delivered',
      },
    });
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    await deliver(ds, terminalMsg(turnId, { outputDisposition: 'nothing_to_send' }));
    await settle(ds);

    expect(sessionReplyMock).not.toHaveBeenCalled();
    expect(ds.silentIdleTurnId).toBeUndefined();
  });

  it('routes a cross-chat silent receipt back to the followed thread', async () => {
    botConfig.disableStreamingCard = true;
    const ds = makeDs();
    const turnId = 'om_human_cross_chat';
    bindMention(ds, turnId, false);
    ds.session.turnReplyContexts![turnId] = {
      ...ds.session.turnReplyContexts![turnId],
      target: { mode: 'plain', chatId: ds.chatId },
      crossChatOrigin: {
        sourceChatId: ds.chatId,
        followedChatId: 'oc_work_group',
        followedRootMessageId: 'om_work_root',
      },
    };
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    await deliver(ds, terminalMsg(turnId, { outputDisposition: 'nothing_to_send' }));
    await settle(ds);

    await vi.waitFor(() => expect(sessionReplyMock).toHaveBeenCalledTimes(1));
    expect(sessionReplyMock.mock.calls[0]?.[2]).toBe('text');
    expect(sessionReplyMock.mock.calls[0]?.[5]?.replyTarget).toEqual({
      mode: 'thread',
      rootMessageId: 'om_work_root',
    });
  });

  it('skips a silent bot receipt superseded by a newer turn', async () => {
    botConfig.disableStreamingCard = true;
    const ds = makeDs();
    bindMention(ds, 'om_bot_superseded', true);
    ds.currentTurnId = 'om_newer_human_turn';
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    await deliver(ds, terminalMsg('om_bot_superseded', { outputDisposition: 'nothing_to_send' }));
    await settle(ds);

    expect(sessionReplyMock).not.toHaveBeenCalled();
    expect(ds.silentIdleTurnId).toBeUndefined();
  });

  it('keeps an ambiguous failure on the existing failure-card UI without adding a strip', async () => {
    const ds = makeDs();
    bindLarkTurn(ds, 'om_turn_ambiguous');
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', terminalMsg('om_turn_ambiguous', {
      status: 'ambiguous',
      errorCode: 'cli_exit',
    }));

    await vi.waitFor(() => expect(sessionReplyMock).toHaveBeenCalledTimes(1));
    expect(buildTurnFailedCard).toHaveBeenCalledTimes(1);
    expect(buildTurnTerminalReceiptCard).not.toHaveBeenCalled();
  });

  it.each(['failed', 'cancelled'] as const)(
    'does not append a terminal strip for a %s turn',
    async status => {
      const ds = makeDs();
      bindLarkTurn(ds, `om_turn_${status}`);
      __testOnly_setupWorkerHandlers(ds, ds.worker as any);

      await deliver(ds, terminalMsg(`om_turn_${status}`, { status }));
      await settle(ds);

      expect(buildTurnTerminalReceiptCard).not.toHaveBeenCalled();
    },
  );

  it('waits for the same-turn fallback answer before posting the strip', async () => {
    const ds = makeDs();
    bindLarkTurn(ds, 'om_turn_ordered');
    const finishAnswer = beginFinalOutputDelivery(ds, 'om_turn_ordered');
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    await deliver(ds, terminalMsg('om_turn_ordered'));
    // The handler has returned with the strip claimed, yet nothing is posted
    // while the same turn's answer is still in flight.
    expect(ds.terminalReceiptTurnIds?.has('om_turn_ordered')).toBe(true);
    expect(sessionReplyMock).not.toHaveBeenCalled();

    finishAnswer();
    await settle(ds);
    expect(sessionReplyMock).toHaveBeenCalledTimes(1);
  });

  it('deduplicates duplicate terminal events with one stable provider UUID', async () => {
    const ds = makeDs();
    bindLarkTurn(ds, 'om_turn_duplicate');
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', terminalMsg('om_turn_duplicate', { dispatchAttempt: 1 }));
    (ds.worker as any).emit('message', terminalMsg('om_turn_duplicate', { dispatchAttempt: 2 }));

    await vi.waitFor(() => expect(sessionReplyMock).toHaveBeenCalledTimes(1));
    expect(ds.terminalReceiptTurnIds?.has('om_turn_duplicate')).toBe(true);
  });

  it.each([
    ['before the terminal', false],
    ['while its answer drains', true],
  ] as const)('still closes an explicitly @\'d silent turn when a newer turn took the card %s', async (_label, duringDrain) => {
    const turnId = `om_turn_silent_superseded_${duringDrain}`;
    const ds = makeDs();
    bindLarkTurn(ds, turnId);
    recordTurnExplicitMention(ds, turnId, true);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    const finishAnswer = duringDrain ? beginFinalOutputDelivery(ds, turnId) : undefined;
    if (!duringDrain) ds.currentTurnId = 'om_turn_newer';
    const handled = deliver(ds, terminalMsg(turnId, { outputDisposition: 'nothing_to_send' }));
    if (duringDrain) {
      ds.currentTurnId = 'om_turn_newer';
      finishAnswer!();
    }
    await handled;
    await settle(ds);
    // The strip and the live card belong to the newer turn now; the dispatched
    // turn's closure is the text receipt.
    expect(buildTurnTerminalReceiptCard).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(sessionReplyMock).toHaveBeenCalledTimes(1));
    expect(sessionReplyMock.mock.calls[0]?.[2]).toBe('text');
  });

  it('keeps a backlog of silent bot mentions on the latest work card without posting text', async () => {
    const ds = makeDs();
    botConfig.cliId = ds.session.cliId = 'codex';
    ds.workerReady = true;
    ds.streamCardId = 'om_stream';
    ds.lastScreenStatus = 'idle';
    const turns = Array.from({ length: 9 }, (_, i) => 'om_peer_' + i);
    for (const id of turns) bindMention(ds, id, true);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    for (const id of turns) {
      await deliver(ds, terminalMsg(id, { outputDisposition: 'nothing_to_send' }));
      await settle(ds);
      if (id !== turns.at(-1)) expect(ds.silentIdleTurnId).toBeUndefined();
    }
    expect(ds.silentIdleTurnId).toBe(turns.at(-1));
    expect(sessionReplyMock).not.toHaveBeenCalled();
  });

  it('keeps the original human receipt when a bot takes the card and skips the reverse', async () => {
    const ds = makeDs();
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    bindMention(ds, 'om_person', false);
    bindMention(ds, 'om_bot', true);
    await deliver(ds, terminalMsg('om_person', { outputDisposition: 'nothing_to_send' }));
    await settle(ds);
    const finish = beginFinalOutputDelivery(ds, 'om_bot');
    try {
      await deliver(ds, terminalMsg('om_bot', { outputDisposition: 'nothing_to_send' }));
      bindMention(ds, 'om_followup', false);
    } finally {
      finish();
    }
    await settle(ds);
    expect(sessionReplyMock).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.any(String),
      'text', ds.larkAppId, 'om_person', expect.anything());
  });

  it('with cards off, keeps current bot receipts and required warnings but skips older bot receipts', async () => {
    botConfig.disableStreamingCard = true;
    const ds = makeDs();
    ds.initConfig = { finalOutputHandoff: { version: 2, token: 'trial', frozenImOnly: true } } as DaemonSession['initConfig'];
    const ids = ['om_bot_old', 'om_bot_required', 'om_bot_current'];
    for (const id of ids) bindMention(ds, id, true);
    outputDeliveryJournal(dataDir, ds.larkAppId).rememberSink(ds.session.sessionId, 'om_bot_required', {
      kind: 'im', context: ds.session.turnReplyContexts!.om_bot_required,
      chatId: ds.chatId, chatType: ds.chatType, answerRequired: true,
    });
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    for (const id of ids) {
      await deliver(ds, terminalMsg(id, { outputDisposition: 'nothing_to_send', dispatchAttempt: 1 }));
      await settle(ds);
    }
    expect(sessionReplyMock.mock.calls.map((call: any[]) => call[4])).toEqual(['om_bot_required', 'om_bot_current']);
  });

  it('skips a silent bot receipt when a human takes over just before the provider write', async () => {
    botConfig.disableStreamingCard = true;
    const ds = makeDs();
    bindMention(ds, 'om_bot_in_flight', true);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    const sent = vi.fn();
    sessionReplyMock.mockImplementationOnce(async (...args: any[]) => {
      bindMention(ds, 'om_person_takeover', false);
      await args[5].beforeWrite();
      sent();
      return 'om_posted';
    });
    await deliver(ds, terminalMsg('om_bot_in_flight', { outputDisposition: 'nothing_to_send' }));
    await settle(ds);
    expect(sessionReplyMock).toHaveBeenCalledOnce();
    expect(sent).not.toHaveBeenCalled();
  });

  it('puts the rows on a zero-injection final card that lands after the terminal', async () => {
    const turnId = 'om_turn_zero_prompt_late_final';
    const ds = claudeSessionTrackingTurn(turnId, { promptInjection: 'none' });
    ds.session.promptInjection = 'none';
    try {
      // The terminal finds no final in flight (a V2 handoff still waits for
      // the output ledger), so the card is not there yet.
      await deliver(ds, terminalMsg(turnId));
      await settle(ds);
      expect(insertCardElements).not.toHaveBeenCalled();
      sessionReplyMock.mockResolvedValueOnce('om_late_bridge_final' as any);
      await deliver(ds, {
        type: 'final_output', sessionId: 'sid-terminal-receipt', content: '晚到的最终回复',
        lastUuid: 'uuid-late-final', turnId,
      } satisfies WorkerToDaemon);
      await settle(ds);
      await deliver(ds, { type: 'prompt_suggestion', text: '继续', turnId });
      await deliver(ds, { type: 'cli_recap', text: AWAY_SUMMARY, turnId });
      await nextStepIdle(ds);
      await recapIdle(ds);
      const inserted = vi.mocked(insertCardElements).mock.calls;
      expect(inserted.map(call => (call[3][0] as any).element_id).sort()).toEqual(['botmux_next_step', 'botmux_turn_recap']);
      expect(inserted.every(call => call[6] === 'om_late_bridge_final')).toBe(true);
    } finally {
      disposeOrdinaryTurnRecovery(ds.session);
    }
  });

  it.each([
    ['landed anyway', 'landed'],
    ['did not land', 'not_landed'],
    ['reads back a card without a footer', 'no_footer'],
  ] as const)('closes a superseded silent turn once when its failed footer write %s', async (_label, readback) => {
    const landed = readback === 'landed';
    const turnId = `om_turn_silent_footer_commit_unknown_${readback}`;
    const ds = makeDs();
    bindLarkTurn(ds, turnId);
    recordTurnExplicitMention(ds, turnId, true);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    const card = (footer: string) => ({ items: [{ chat_id: 'oc_chat', msg_type: 'interactive', body: {
      content: JSON.stringify({ schema: '2.0', body: { elements: [
        { tag: 'markdown', content: 'answer' },
        { tag: 'markdown', element_id: 'botmux_reply_footer', content: footer },
      ] } }),
    } }] }) as any;
    // Every write times out; the last one was in fact applied.
    vi.mocked(getMessageDetail)
      .mockResolvedValueOnce(card('brand')).mockResolvedValueOnce(card('brand')).mockResolvedValueOnce(card('brand'))
      .mockResolvedValueOnce(readback === 'no_footer'
        ? { items: [{ chat_id: 'oc_chat', msg_type: 'interactive', body: {
          content: JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'answer' }] } }),
        } }] } as any
        : card(landed ? 'brand terminal:silent' : 'brand'));
    vi.mocked(patchCardStreamElement)
      .mockRejectedValueOnce(new Error('timeout')).mockRejectedValueOnce(new Error('timeout')).mockRejectedValueOnce(new Error('timeout'));
    const finishAnswer = beginFinalOutputDelivery(ds, turnId);
    // The terminal is handled as silent (no card yet) and waits for the drain.
    await deliver(ds, terminalMsg(turnId, { outputDisposition: 'nothing_to_send' }));
    // The reply card is recorded and a newer turn starts before the drain ends.
    (ds.worker as any).emit('message', {
      type: 'explicit_reply_observed', turnId, messageId: 'om_silent_answer',
      responseKind: 'final', terminalCarrier: 'standard_reply_card',
    } satisfies WorkerToDaemon);
    ds.currentTurnId = 'om_turn_newer';
    finishAnswer();
    await settle(ds);
    expect(vi.mocked(buildTurnTerminalFooterPatch).mock.calls[0]?.[1]).toBe('silent');
    expect(patchCardStreamElement).toHaveBeenCalledTimes(3);
    if (landed) {
      // A text receipt would go out asynchronously after the drain settles.
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(sessionReplyMock).not.toHaveBeenCalled();
    } else {
      await vi.waitFor(() => expect(sessionReplyMock).toHaveBeenCalledTimes(1));
      expect(sessionReplyMock.mock.calls[0]?.[2]).toBe('text');
    }
  }, 20_000);

  it('still closes a superseded silent turn when its footer was never written (reads failed)', async () => {
    const turnId = 'om_turn_silent_footer_read_failed';
    const ds = makeDs();
    bindLarkTurn(ds, turnId);
    recordTurnExplicitMention(ds, turnId, true);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    // The card cannot be read at all while the network is down.
    const readCard = vi.mocked(getMessageDetail).getMockImplementation()!;
    vi.mocked(getMessageDetail).mockImplementation(async () => { throw new Error('network'); });
    try {
      const finishAnswer = beginFinalOutputDelivery(ds, turnId);
      await deliver(ds, terminalMsg(turnId, { outputDisposition: 'nothing_to_send' }));
      (ds.worker as any).emit('message', {
        type: 'explicit_reply_observed', turnId, messageId: 'om_silent_unread_answer',
        responseKind: 'final', terminalCarrier: 'standard_reply_card',
      } satisfies WorkerToDaemon);
      ds.currentTurnId = 'om_turn_newer';
      finishAnswer();
      await settle(ds);
      expect(patchCardStreamElement).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(sessionReplyMock).toHaveBeenCalledTimes(1));
      expect(sessionReplyMock.mock.calls[0]?.[2]).toBe('text');
    } finally {
      vi.mocked(getMessageDetail).mockImplementation(readCard);
    }
  }, 20_000);

  it('drops 等待输入 from a footer written after a newer turn started during the retry backoff', async () => {
    const turnId = 'om_turn_receipt_retry_superseded';
    const ds = makeDs();
    bindLarkTurn(ds, turnId);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    (ds.worker as any).emit('message', {
      type: 'explicit_reply_observed', turnId, messageId: 'om_retry_answer',
      responseKind: 'final', terminalCarrier: 'standard_reply_card',
    } satisfies WorkerToDaemon);
    vi.mocked(patchCardStreamElement).mockImplementationOnce(async () => {
      queueMicrotask(() => { ds.currentTurnId = 'om_turn_newer'; });
      throw new Error('lark unavailable');
    });
    await deliver(ds, terminalMsg(turnId));
    await settle(ds);
    // The footer written by each attempt (the readback builds pass no lineage).
    expect(vi.mocked(buildTurnTerminalFooterPatch).mock.calls.map(call => call[3]).filter(Boolean))
      .toEqual([{ superseded: false }, { superseded: true }]);
    expect(patchCardStreamElement).toHaveBeenCalledTimes(2);
  });

  it('drops 等待输入 when a newer turn starts while the card id resolves', async () => {
    const turnId = 'om_turn_receipt_cardid_superseded';
    const ds = makeDs();
    bindLarkTurn(ds, turnId);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    (ds.worker as any).emit('message', {
      type: 'explicit_reply_observed', turnId, messageId: 'om_cardid_answer',
      responseKind: 'final', terminalCarrier: 'standard_reply_card',
    } satisfies WorkerToDaemon);
    let releaseCardId!: (cardId: string) => void;
    vi.mocked(resolveCardKitId).mockImplementationOnce(() => new Promise<string>(resolve => { releaseCardId = resolve; }));
    await deliver(ds, terminalMsg(turnId));
    await vi.waitFor(() => expect(releaseCardId).toBeTypeOf('function'));
    ds.currentTurnId = 'om_turn_newer';
    releaseCardId('card_answer');
    await settle(ds);
    expect(vi.mocked(buildTurnTerminalFooterPatch).mock.calls.map(call => call[3]).filter(Boolean)).toEqual([{ superseded: true }]);
    expect(patchCardStreamElement).toHaveBeenCalledTimes(1);
  });

  it('posts no text receipt for a silent turn nobody @\'d when a newer turn took the card', async () => {
    const turnId = 'om_turn_silent_unmentioned';
    const ds = makeDs();
    bindLarkTurn(ds, turnId);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    ds.currentTurnId = 'om_turn_newer';
    await deliver(ds, terminalMsg(turnId, { outputDisposition: 'nothing_to_send' }));
    await settle(ds);
    expect(sessionReplyMock).not.toHaveBeenCalled();
  });

  it('retries a failed fallback text receipt when the terminal is replayed', async () => {
    const turnId = 'om_turn_silent_receipt_retry';
    const ds = makeDs();
    bindLarkTurn(ds, turnId);
    recordTurnExplicitMention(ds, turnId, true);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    ds.currentTurnId = 'om_turn_newer';
    sessionReplyMock.mockRejectedValueOnce(new Error('lark unavailable'));
    await deliver(ds, terminalMsg(turnId, { outputDisposition: 'nothing_to_send', dispatchAttempt: 1 }));
    await settle(ds);
    await vi.waitFor(() => expect(ds.silentReceiptTurnIds?.has(turnId)).toBe(false));
    await deliver(ds, terminalMsg(turnId, { outputDisposition: 'nothing_to_send', dispatchAttempt: 2 }));
    await settle(ds);
    await vi.waitFor(() => expect(sessionReplyMock).toHaveBeenCalledTimes(2));
    expect(sessionReplyMock.mock.calls.map(call => call[2])).toEqual(['text', 'text']);
  });

  it('puts the rows on a zero-injection final card that lands after a progress card and the terminal', async () => {
    const turnId = 'om_turn_zero_prompt_progress_then_final';
    const ds = claudeSessionTrackingTurn(turnId, { promptInjection: 'none' });
    ds.session.promptInjection = 'none';
    try {
      (ds.worker as any).emit('message', {
        type: 'explicit_reply_observed', turnId, messageId: 'om_progress_note',
        responseKind: 'progress', terminalCarrier: 'standard_reply_card',
      } satisfies WorkerToDaemon);
      await deliver(ds, terminalMsg(turnId));
      await settle(ds);
      sessionReplyMock.mockResolvedValueOnce('om_final_after_progress' as any);
      await deliver(ds, {
        type: 'final_output', sessionId: 'sid-terminal-receipt', content: '进度之后的最终回复',
        lastUuid: 'uuid-final-after-progress', turnId,
      } satisfies WorkerToDaemon);
      await settle(ds);
      await deliver(ds, { type: 'prompt_suggestion', text: '继续', turnId });
      await deliver(ds, { type: 'cli_recap', text: AWAY_SUMMARY, turnId });
      await nextStepIdle(ds);
      await recapIdle(ds);
      const inserted = vi.mocked(insertCardElements).mock.calls;
      expect(inserted.map(call => (call[3][0] as any).element_id).sort()).toEqual(['botmux_next_step', 'botmux_turn_recap']);
      expect(inserted.every(call => call[6] === 'om_final_after_progress')).toBe(true);
    } finally {
      disposeOrdinaryTurnRecovery(ds.session);
    }
  });

  it('does not add a text receipt once the strip was attempted', async () => {
    const turnId = 'om_turn_silent_strip_then_newer';
    const ds = makeDs();
    bindLarkTurn(ds, turnId);
    recordTurnExplicitMention(ds, turnId, true);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    // The strip's first send fails (it may still have landed); a newer turn
    // arrives during the retry backoff.
    sessionReplyMock.mockImplementationOnce(async () => {
      queueMicrotask(() => { ds.currentTurnId = 'om_turn_newer'; });
      throw new Error('lark timeout');
    });
    await deliver(ds, terminalMsg(turnId, { outputDisposition: 'nothing_to_send' }));
    await settle(ds);
    expect(buildTurnTerminalReceiptCard).toHaveBeenCalledWith('silent', expect.anything());
    expect(sessionReplyMock.mock.calls.map(call => call[2])).toEqual(['interactive']);
  });

  it('keeps the strip but still puts the 下一步 row on a reply card whose footer is turned off', async () => {
    botConfig.replyCardNextStep = true;
    const turnId = 'om_turn_footerless_rows';
    const ds = makeDs();
    bindLarkTurn(ds, turnId);
    const footerless = {
      items: [{ chat_id: 'oc_chat', msg_type: 'interactive', body: {
        content: JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'answer' }] } }),
      } }],
    } as any;
    // Read once by the receipt route, once by the row placement.
    vi.mocked(getMessageDetail).mockResolvedValueOnce(footerless).mockResolvedValueOnce(footerless);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    (ds.worker as any).emit('message', {
      type: 'explicit_reply_observed', turnId, messageId: 'om_footerless_answer',
      responseKind: 'final', terminalCarrier: 'standard_reply_card',
    } satisfies WorkerToDaemon);
    await deliver(ds, terminalMsg(turnId));
    await settle(ds);
    expect(patchCardStreamElement).not.toHaveBeenCalled();
    expect(buildTurnTerminalReceiptCard).toHaveBeenCalledWith('completed', expect.anything());
    await deliver(ds, { type: 'prompt_suggestion', text: '继续', turnId });
    await nextStepIdle(ds);
    expect(insertCardElements).toHaveBeenCalledTimes(1);
    const [, , placement, elements, , , messageId] = vi.mocked(insertCardElements).mock.calls[0];
    expect([placement, (elements[0] as any).element_id, messageId]).toEqual([{ type: 'append' }, 'botmux_next_step', 'om_footerless_answer']);
  });

  it.each([
    ['the turn is still the latest', undefined, false],
    ['a newer turn already runs', 'om_turn_after_type_ahead', true],
  ] as const)('marks the reply card as awaiting input only when %s', async (_label, newer, superseded) => {
    const turnId = `om_turn_receipt_wording_${superseded}`;
    const ds = makeDs();
    bindLarkTurn(ds, turnId);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    (ds.worker as any).emit('message', {
      type: 'explicit_reply_observed', turnId, messageId: 'om_wording_answer',
      responseKind: 'final', terminalCarrier: 'standard_reply_card',
    } satisfies WorkerToDaemon);
    if (newer) ds.currentTurnId = newer;
    await deliver(ds, terminalMsg(turnId));
    await settle(ds);
    expect(buildTurnTerminalFooterPatch).toHaveBeenCalledWith(expect.any(String), 'completed', expect.anything(), { superseded });
    expect(patchCardStreamElement).toHaveBeenCalledTimes(1);
  });

  it('does not append a stale awaiting-input strip after a newer turn starts', async () => {
    const ds = makeDs();
    bindLarkTurn(ds, 'om_turn_old');
    const finishAnswer = beginFinalOutputDelivery(ds, 'om_turn_old');
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    const handled = deliver(ds, terminalMsg('om_turn_old'));
    ds.currentTurnId = 'om_turn_new';
    finishAnswer();

    await handled;
    await settle(ds);
    expect(sessionReplyMock).not.toHaveBeenCalled();
    expect(ds.terminalReceiptTurnIds?.has('om_turn_old')).toBe(true);
  });

  it.each([
    ['card-off', { disableStreamingCard: true }],
    ['private-card', { privateCard: true }],
    ['transcript delivery', { replyDelivery: 'transcript' }],
  ])('keeps %s sessions on their existing UI contract', async (_label, override) => {
    Object.assign(botConfig, override);
    const ds = makeDs();
    bindLarkTurn(ds, 'om_turn_excluded');
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    await deliver(ds, terminalMsg('om_turn_excluded'));
    await settle(ds);

    expect(sessionReplyMock).not.toHaveBeenCalled();
  });

  it.each([
    ['card-off', { disableStreamingCard: true }],
    ['private-card', { privateCard: true }],
    ['transcript delivery', { replyDelivery: 'transcript' }],
    ['no-card chat', { noCardChats: ['oc_chat'] }],
  ])('keeps the legacy explicit-@ silent receipt in %s sessions', async (_label, override) => {
    Object.assign(botConfig, override);
    const ds = makeDs();
    bindLarkTurn(ds, 'om_turn_excluded_silent');
    recordTurnExplicitMention(ds, 'om_turn_excluded_silent', true);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', terminalMsg('om_turn_excluded_silent', {
      outputDisposition: 'nothing_to_send',
    }));

    await vi.waitFor(() => expect(sessionReplyMock).toHaveBeenCalledTimes(1));
    expect(buildTurnTerminalReceiptCard).not.toHaveBeenCalled();
    expect(sessionReplyMock.mock.calls[0]?.[2]).toBe('text');
  });

  it('does not duplicate the terminal UI of unified reply-card mode', async () => {
    Object.assign(botConfig, { cliId: 'codex', replyCardMode: 'unified' });
    const ds = makeDs();
    ds.session.cliId = 'codex';
    bindLarkTurn(ds, 'om_turn_unified');
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    await deliver(ds, terminalMsg('om_turn_unified'));
    await settle(ds);
    // The unified reply card owns the terminal UI and publishes it in the
    // background (store lock + durable write, then POST). Wait for that POST —
    // the reply-card transport is the sender that passes a beforeWrite guard;
    // left running, it lands in the next test after its mockReset.
    await vi.waitFor(() => expect(sessionReplyMock).toHaveBeenCalledWith(
      expect.anything(), expect.any(String), 'interactive', 'app_test', 'om_turn_unified',
      expect.objectContaining({ beforeWrite: expect.any(Function) }),
    ), { timeout: 5_000, interval: 20 });
    expect(sessionReplyMock).toHaveBeenCalledTimes(1);
    expect(buildTurnTerminalReceiptCard).not.toHaveBeenCalled();
  });

  it('clears a unified card\'s next-step row after the worker was replaced', async () => {
    Object.assign(botConfig, { cliId: 'codex', replyCardMode: 'unified', replyCardNextStep: true });
    const ds = makeDs();
    ds.session.cliId = 'codex';
    bindLarkTurn(ds, 'om_turn_unified_next');
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    await deliver(ds, terminalMsg('om_turn_unified_next'));
    await settle(ds);
    await vi.waitFor(() => expect(sessionReplyMock).toHaveBeenCalledTimes(1), { timeout: 5_000, interval: 20 });
    await deliver(ds, { type: 'prompt_suggestion', text: '跑一下 bun test', turnId: 'om_turn_unified_next' });
    await vi.waitFor(async () => {
      await nextStepIdle(ds);
      expect(vi.mocked(updateMessage).mock.calls.some(call => String(call[2]).includes('botmux_next_step'))).toBe(true);
    }, { timeout: 5_000, interval: 20 });
    // The worker that settled this turn is gone (suspend / restart / crash)
    // before the next turn starts; the row must still come off.
    const replacement = new EventEmitter() as any;
    replacement.killed = false;
    replacement.send = vi.fn();
    ds.worker = replacement;
    vi.mocked(updateMessage).mockClear();
    noteNextStepTurnStarted(ds, 'om_turn_after_restart', nextStepIo);
    await nextStepIdle(ds);
    const patches = vi.mocked(updateMessage).mock.calls.map(call => String(call[2]));
    expect(patches.length).toBeGreaterThan(0);
    expect(patches.at(-1)).not.toContain('botmux_next_step');
  });

  it('renders the recap panel on a unified reply card once the CLI recaps the turn', async () => {
    Object.assign(botConfig, { cliId: 'claude-code', replyCardMode: 'unified', replyCardRecap: true });
    const ds = makeDs();
    ds.session.cliId = 'claude-code';
    ds.workingDir = '/work/app';
    bindLarkTurn(ds, 'om_turn_unified_recap');
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    await deliver(ds, terminalMsg('om_turn_unified_recap'));
    await settle(ds);
    await vi.waitFor(() => expect(sessionReplyMock).toHaveBeenCalledTimes(1), { timeout: 5_000, interval: 20 });
    const patched = () => vi.mocked(updateMessage).mock.calls.map(call => String(call[2]));
    // A replayed terminal for the same turn; still nothing to show.
    await deliver(ds, terminalMsg('om_turn_unified_recap'));
    await settle(ds);
    await recapIdle(ds);
    expect(patched().some(card => card.includes('botmux_turn_recap'))).toBe(false);
    await deliver(ds, { type: 'cli_recap', text: AWAY_SUMMARY, turnId: 'om_turn_unified_recap' });
    await vi.waitFor(async () => {
      await recapIdle(ds);
      expect(patched().at(-1)).toContain('botmux_turn_recap');
      expect(patched().at(-1)).toContain(AWAY_SUMMARY.slice(0, 30));
    }, { timeout: 5_000, interval: 20 });
  });

  it('excludes silent schedules, VC receivers, and turns without a frozen Lark context', async () => {
    const schedule = makeDs();
    bindLarkTurn(schedule, 'schedule:task:fire');
    armSilentScheduledTurn(schedule, 'schedule:task:fire');
    __testOnly_setupWorkerHandlers(schedule, schedule.worker as any);
    const scheduleHandled = deliver(schedule, terminalMsg('schedule:task:fire'));

    const vc = makeDs();
    (vc.session as any).vcMeetingReceiver = true;
    bindLarkTurn(vc, 'om_turn_vc');
    __testOnly_setupWorkerHandlers(vc, vc.worker as any);
    const vcHandled = deliver(vc, terminalMsg('om_turn_vc'));

    const api = makeDs();
    api.currentTurnId = 'trigger-api';
    __testOnly_setupWorkerHandlers(api, api.worker as any);
    const apiHandled = deliver(api, terminalMsg('trigger-api'));

    await Promise.all([scheduleHandled, vcHandled, apiHandled]);
    await Promise.all([schedule, vc, api].map(settle));
    expect(sessionReplyMock).not.toHaveBeenCalled();
  });

  it('retries transport failure with the same UUID', async () => {
    const ds = makeDs();
    bindLarkTurn(ds, 'om_turn_retry');
    sessionReplyMock
      .mockRejectedValueOnce(new Error('lark timeout'))
      .mockResolvedValueOnce('om_terminal_receipt' as any);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', terminalMsg('om_turn_retry'));
    // Use the production one-second retry delay here. Bun and Node advance
    // promise continuations around fake timers differently, which made this
    // transport assertion runtime-dependent even though the retry was sound.
    await vi.waitFor(() => expect(sessionReplyMock).toHaveBeenCalledTimes(2), {
      timeout: 2_500,
      interval: 20,
    });
    expect((sessionReplyMock.mock.calls[0]?.[5] as any).uuid)
      .toBe((sessionReplyMock.mock.calls[1]?.[5] as any).uuid);
  });

  it('admits Antigravity scheduled final_output handoff under frozenImOnly and settles back to worker', async () => {
    Object.assign(botConfig, { cliId: 'antigravity' });
    const ds = makeDs();
    ds.session.cliId = 'antigravity';
    ds.initConfig = { finalOutputHandoff: { version: 2, token: 'trial', frozenImOnly: true } } as DaemonSession['initConfig'];
    bindLarkTurn(ds, 'om_origin_topic', 'om_origin_root');
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    const turnId = 'scheduled-task-1@step-1';
    const baseOutput = {
      type: 'final_output' as const,
      sessionId: ds.session.sessionId,
      turnId,
      replyTurnId: 'om_origin_topic',
      content: '定时任务巡检完成，一切正常。',
      lastUuid: 'agy-sched-1',
    };
    const { id, fingerprint } = outputSnapshot(ds.larkAppId, baseOutput);
    const msg: WorkerToDaemon = {
      ...baseOutput,
      handoff: { version: 2, id, fingerprint, token: 'trial' },
    };

    await deliver(ds, msg);
    await settle(ds);

    expect(sessionReplyMock).toHaveBeenCalledTimes(1);
    const call = sessionReplyMock.mock.calls[0] as any[];
    expect(String(call[1])).toContain('定时任务巡检完成，一切正常。');
    expect(call[5]?.replyTarget).toEqual({ mode: 'thread', rootMessageId: 'om_origin_root' });
    expect((ds.worker as any).send).toHaveBeenCalledWith({
      type: 'final_output_settled',
      id,
      fingerprint,
      token: 'trial',
    });
    expect(outputDeliveryJournal(dataDir, ds.larkAppId).read(id)).toMatchObject({ state: 'settled' });
  });

  it('keeps rejecting non-Antigravity scheduled final_output handoff under frozenImOnly', async () => {
    Object.assign(botConfig, { cliId: 'codex' });
    const ds = makeDs();
    ds.session.cliId = 'codex';
    ds.initConfig = { finalOutputHandoff: { version: 2, token: 'trial', frozenImOnly: true } } as DaemonSession['initConfig'];
    bindLarkTurn(ds, 'om_origin_topic', 'om_origin_root');
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    const turnId = 'scheduled-task-2@step-1';
    const baseOutput = {
      type: 'final_output' as const,
      sessionId: ds.session.sessionId,
      turnId,
      replyTurnId: 'om_origin_topic',
      content: '不应绕过 frozenImOnly 的回复',
      lastUuid: 'codex-sched-1',
    };
    const { id, fingerprint } = outputSnapshot(ds.larkAppId, baseOutput);
    const msg: WorkerToDaemon = {
      ...baseOutput,
      handoff: { version: 2, id, fingerprint, token: 'trial' },
    };

    await deliver(ds, msg);
    await settle(ds);

    expect(sessionReplyMock).not.toHaveBeenCalled();
    expect((ds.worker as any).send).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'final_output_settled', id }),
    );
    expect(outputDeliveryJournal(dataDir, ds.larkAppId).read(id)).toBeUndefined();
  });
});
