import { createHash } from 'node:crypto';
import { antigravityBackgroundDeliveryPath, beginAntigravityBackgroundDelivery, completeAntigravityBackgroundDelivery, skipAntigravityBackgroundDelivery, readAntigravityBackgroundDelivery } from '../src/services/antigravity-background-delivery.js';
import { loadWorkerPoolClosure, loadWorkerPoolFunction } from './helpers/worker-pool-function-harness.js';
import { buildBtwReplyCard, buildCanonicalFinalReplyCard } from '../src/im/lark/md-card.js';
import { loadWorkerPoolMessageHandlers } from './helpers/worker-pool-message-harness.js';
import { larkTransportEnabled } from '../src/core/types.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, existsSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AntigravityBackgroundReplyPreview,
  antigravityPreviewSuppressedByFinalSend,
  isAntigravityBackgroundReply,
  isAntigravityOrdinaryProgress,
} from '../src/services/antigravity-background-reply.js';
import { drainAntigravityTranscript, hasAntigravityPendingTasks, clearAntigravityTranscriptTurnState } from '../src/services/antigravity-transcript.js';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import { createAntigravityAdapter, isAntigravityInterruptedScreen, parseAntigravityFooterCounts, parseAntigravityFooterEvidence, parseAntigravityFooterSubagents } from '../src/adapters/cli/antigravity.js';
import { withoutReplySecrets } from '../src/core/guest-guard/secret-redaction.js';
import { shouldDeferAntigravityQuietFinalForProgramStatus } from '../src/core/program-status-gate.js';
import { STALE_PROGRAM_STATUS_QUIET_MS } from '../src/utils/stale-program-status.js';
import {
  antigravitySupersededHostDeferIndex,
  attributableBridgeReplyMarkers,
  attributableSupersededFinalMarkers,
  bridgeGateInputForTurn,
  bridgePostText,
  composeFailedBridgeFallbackContent,
  isBridgeNothingToSendFinal,
  isFinalBridgeSendMarker,
  resolveAntigravityFoldedHostDeliveredFinalMarkers,
  shouldDeferAntigravitySupersededHostEmit,
  shouldSuppressStructuredFallback,
  structuredFallbackKind,
  type BridgeSendMarker,
} from '../src/services/bridge-fallback-gate.js';
import { loadWorkerMessageHandler, loadWorkerFunction } from './helpers/worker-function-harness.js';

afterEach(() => vi.useRealTimers());

function rig(sharedRoot?: string) {
  const root = sharedRoot ?? mkdtempSync(join(tmpdir(), 'agy-background-reply-'));
  const path = join(root, 'transcript.jsonl');
  const markerPath = join(root, 'turn-sends.jsonl');
  const receiptPath = antigravityBackgroundDeliveryPath(root, 'sid-background')!;
  const queue = new CodexBridgeQueue();
  const scope: Record<string, any> = {
    structuredBridgeIs: (id: string) => id === 'antigravity',
    antigravityPendingRebind: false,
    antigravityBridgeState: () => scope.state,
    state: {},
    WORKER_STARTED_AT_MS: 0,
    hasAntigravityPendingTasks,
    antigravityBackgroundReplyPreview: new AntigravityBackgroundReplyPreview(() => receiptPath),
    codexBridgeFallbackActive: () => true,
    sessionId: 'sid-background',
    replyDeliveryMode: () => 'transcript',
    bridgeMarkerPath: () => markerPath,
    closeRequested: false,
    existsSync, readFileSync,
    codexBridgeQueue: queue,
    codexBridgeOffset: 0,
    codexBridgePendingTail: '',
    backend: {},
    backendScreenEvidenceIsAuthoritativeForMutation: () => true,
    cliAdapter: createAntigravityAdapter(),
    screen: '>\n────────\n? for shortcuts · 1 task(s) · /tasks',
    captureAntigravityFooterScreen: () => scope.screen,
    busyProbeRegion: (s: string) => s,
    stripAnsiScreenText: (s: string) => s,
    isAntigravityInterruptedScreen,
    parseAntigravityFooterCounts, parseAntigravityFooterEvidence, parseAntigravityFooterSubagents,
    antigravityInterruptedFallbackWatchdog: { observe: () => false },
    antigravityFooterSubagents: 0,
    antigravityHeldForFooterSubagents: false,
    antigravityFooterTaskEvidenceForActiveTurn: () => scope.newTask,
    newTask: true,
    shouldDeferAntigravityQuietFinalForProgramStatus: () => false,
    shouldFireIdleAfterAntigravityQuietFlush: () => false,
    STALE_PROGRAM_STATUS_QUIET_MS: 1000,
    lastInitConfig: { cliId: 'antigravity', chatId: 'oc_test', rootMessageId: 'om_root', promptInjection: 'default' },
    followUpReplyLive: undefined,
    foldReplyEnabled: () => scope.followUpReplyLive ?? scope.lastInitConfig?.followUpReply === true,
    send: vi.fn(),
    log: vi.fn(),
    emitReadyCodexTurns: vi.fn(),
    codexBridgeIngest: vi.fn((options: any) => {
      const result = drainAntigravityTranscript(path, scope.codexBridgeOffset, scope.state, {
        flushTrailingFinal: options.flushAntigravityTrailingFinal,
        expectedTrailingFinal: options.expectedAntigravityTrailingFinal,
      });
      scope.state = result.state;
      queue.ingest(result.events);
      options.onDrainedEvents(result.events);
    }),
  };
  scope.readSendMarkers = loadWorkerFunction('readSendMarkers', scope);
  scope.publishAntigravityBackgroundReply = loadWorkerFunction('publishAntigravityBackgroundReply', scope);
  const tick = loadWorkerFunction<() => void>('maybeFlushAntigravityTrailingFinalOnQuietTick', scope);
  const observe = loadWorkerFunction<(event: any, turn: any) => void>('observeCodexMidTurnReply', scope);
  queue.setMidTurnReplyObserver(observe);
  let step = 0;
  const append = (...records: object[]) => {
    appendFileSync(path, records.map(record => JSON.stringify({ step_index: step++, created_at: new Date().toISOString(), ...record }) + '\n').join(''));
    const result = drainAntigravityTranscript(path, scope.codexBridgeOffset, scope.state);
    scope.state = result.state;
    scope.codexBridgeOffset = result.newOffset;
    scope.codexBridgePendingTail = result.pendingTail;
    queue.ingest(result.events);
  };
  return { scope, queue, append, tick, root, path, receiptPath,
    markers: (records: object[]) => writeFileSync(markerPath, records.map(record => JSON.stringify(record) + '\n').join('')),
    close: () => rmSync(root, { recursive: true, force: true }) };
}

const user = (content: string) => ({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content });
const answer = (content: string) => ({ type: 'PLANNER_RESPONSE', content });
const running = { type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: native/task-watcher' };


function enableRealFinalEmitter(h: ReturnType<typeof rig>) {
  const scope = h.scope;
  const queue = h.queue;
  const preview = scope.antigravityBackgroundReplyPreview;
  const path = h.path;
  const markers: BridgeSendMarker[] = [];
  const sentFinals: any[] = [];
  const absorbed: any[] = [];
  const terminals: any[] = [];
  const additions: Record<string, any> = {
      sessionId: 'sid-same-text',
      cliSpawnGeneration: 1,
      structuredBridgeIs: (id: string) => id === 'antigravity',
      bridgeSpecFor: (id?: string) => (id === 'antigravity' ? { stateCommit: 'ingest' } : undefined),
      codexBridgeFallbackActive: () => true,
      codexBridgeBaselineDone: true,
      codexBridgeRolloutPath: path,
      codexBridgeOffset: 0,
      codexBridgePendingTail: '',
      structuredBridgeDriverState: {},
      antigravityBridgeState: () => scope.structuredBridgeDriverState,
      codexBridgeQueue: queue,
      antigravityBackgroundReplyPreview: preview,
      rpcTurnsAwaitingActivation: new Map(),
      rpcTranscriptIngestBlockedByAwaitingActivation: () => false,
      lastInitConfig: { cliId: 'antigravity', adoptMode: false, chatId: 'oc_test', rootMessageId: 'om_root' },
      cliAdapter: { id: 'antigravity', postTerminalPromptFence: false },
      replyDeliveryMode: () => 'send',
      zeroPromptTerminalSync: () => false,
      isExistingAppServerSharedBridge: () => false,
      universalOutputHandoff: false,
      workerSessionEventScope: undefined,
      recoverTraexQuotaTurn: () => false,
      traexNativeContinuation: { hasTranscriptContinuation: () => false },
      modelRemovalReceipts: new Map(),
      deliveredFinalFailureNoticeSuppressed: () => false,
      usageLimitTracker: { noteTurnCompleted: () => {} },
      ANTIGRAVITY_TURN_SUPERSEDED_ERROR_CODE: 'antigravity_turn_superseded',
      frozenImReplyTurn: () => false,
      readSendMarkers: () => markers,
      bridgeGateInputForTurn,
      structuredFallbackKind,
      attributableBridgeReplyMarkers,
      attributableSupersededFinalMarkers,
      composeFailedBridgeFallbackContent,
      failedBridgeFailureText: (code?: string, summary?: string) => summary ?? code ?? 'failed',
      emptyCompletedBridgeFallbackContent: () => 'empty',
      bridgeTurnOutcome: (turn: { terminalStatus?: string }) =>
        !turn.terminalStatus || turn.terminalStatus === 'completed' ? 'answered' : 'none',
      isFinalBridgeSendMarker,
      resolveAntigravityFoldedHostDeliveredFinalMarkers,
      antigravitySupersededHostDeferIndex,
      shouldDeferAntigravitySupersededHostEmit,
      shouldSuppressStructuredFallback,
      isBridgeNothingToSendFinal,
      bridgePostText,
      formatLocalTurnFields: (u: string, c: string) => ({ userText: u, content: c }),
      attributableExplicitReplyMarkersForTurnWindow: loadWorkerFunction('attributableExplicitReplyMarkersForTurnWindow', {}),
      notifyExplicitRepliesObserved: () => {},
      armPostTerminalInputFence: vi.fn(),
      checkpointCodexAdoptRecovery: vi.fn(),
      checkpointStructuredBridgeRecovery: vi.fn(),
      releaseInputDeliveryQuarantineForStructuredTerminal: vi.fn(),
      retireRpcLifecycleFromStructuredTerminal: vi.fn(),
      retireStructuredTurnAttribution: vi.fn(),
      emitTurnTerminal: (turnId: string, status: string) => { terminals.push({ turnId, status }); },
      send: (msg: any) => {
        if (msg?.type === 'final_output') sentFinals.push({ turnId: msg.turnId, content: msg.content });
        if (msg?.type === 'absorbed_reply') absorbed.push({ turnId: msg.turnId, answer: msg.answer, replyUuid: msg.replyUuid });
      },
      structuredBridgeIngestPath: (p: string, offset: number, opts?: { flushAntigravityTrailingFinal?: boolean }) =>
        drainAntigravityTranscript(p, offset, scope.structuredBridgeDriverState ?? {}, {
          flushTrailingFinal: opts?.flushAntigravityTrailingFinal,
          adoptMode: scope.lastInitConfig?.adoptMode === true,
        }),
      observeStructuredBackgroundTasks: () => {},
      noteSpawnArgvTurnStartTranscriptEvidence: () => {},
      pruneExpiredStructuredHeadsAndEmit: () => {},
      refreshBackgroundWait: () => {},
      idleDetector: undefined,
      OrcaBackend: class {},
      backend: null,
      isPromptReady: false,
      log: () => {},
    };
  for (const [key, value] of Object.entries(additions)) if (!(key in scope)) scope[key] = value;
  scope.emitTurnTerminal = (turnId: string, status: string) => terminals.push({ turnId, status });
  scope.emitReadyCodexTurns = loadWorkerFunction('emitReadyCodexTurns', scope);
  return terminals;
}


function daemonRig(h: ReturnType<typeof rig>, provider = new Map<string, string>()) {
  const receipts: any[] = [];
  const scope: Record<string, any> = {
    ds: { session: { sessionId: h.scope.sessionId, rootMessageId: 'om_root' }, larkAppId: 'app', chatId: 'oc_test' },
    config: { session: { dataDir: h.root } },
    effectiveCliId: 'antigravity', getBot: () => ({ config: { followUpReply: true } }),
    isAntigravityBackgroundReply, isAntigravityOrdinaryProgress,
    managedAuxUiSuppressed: () => false, localeForBot: () => 'en',
    ABSORBED_REPLY_MAX_CHARS: 10000,
    repairReplyMarkdown: (s: string) => s, withoutReplySecrets,
    buildCanonicalFinalReplyCard: ({ markdown }: any) => markdown,
    daemonCardLocalHomeLinkMode: () => undefined,
    isMeetingDrivenTurn: () => false,
    frozenReplyContextForTurn: () => ({ target: undefined }), fallbackTurnId: (_: any, id: string) => id,
    antigravityBackgroundDeliveryPath, beginAntigravityBackgroundDelivery, completeAntigravityBackgroundDelivery, skipAntigravityBackgroundDelivery,
    bridgePostText,
    absorbedReplyUuid: (sid: string, tid: string, uid: string) => `ar_${createHash('sha256').update(`${sid}:${tid}:${uid}`).digest('hex').slice(0,46)}`,
    beginFinalOutputDelivery: () => () => {}, ownsLifecycleMutation: () => true,
    deliverWithRetry: async (fn: () => Promise<string>) => ({ delivered: true, value: await fn() }),
    scopedReply: vi.fn(async (_body: string, _kind: string, _turn: string, opts: any) => {
      if (!provider.has(opts.uuid)) provider.set(opts.uuid, `post-${provider.size+1}`);
      return provider.get(opts.uuid)!;
    }),
    worker: { killed: false, send: (message: any) => {
      receipts.push(message);
      if (message.type === 'absorbed_reply_delivered') h.scope.antigravityBackgroundReplyPreview.acknowledge(message.turnId,message.dispatchAttempt,message.replyUuid);
      if (message.type === 'absorbed_reply_skipped') h.scope.antigravityBackgroundReplyPreview.skip(message.turnId,message.dispatchAttempt,message.replyUuid);
    } },
    logger: { debug: () => {}, warn: () => {}, error: () => {}, info: () => {} }, t: 'test',
  };
  return { scope, receipts, provider, handle: loadWorkerPoolMessageHandlers(['absorbed_reply'], scope, true) };
}

describe('Background preview overlap probes', () => {
  it.each([
    { enabled: true, next: false, missing: false },
    { enabled: false, next: true, missing: false },
    { enabled: true, next: true, missing: true },
  ])('freezes the background card and UUID across retries ($enabled → $next, missing=$missing)', async ({ enabled, next, missing }) => {
    // Real timers only: driving the retry setTimeout through vitest fake timers
    // + advanceTimersByTimeAsync deadlocks under the `bun test` runner (the
    // retry promise never resolves and the case hits the 180s timeout). A short
    // real backoff keeps the test fast on both engines. The preference flip is
    // applied inside the first POST so ordering is deterministic without any
    // timer advancement.
    const h = rig();
    try {
      const { scope, handle } = daemonRig(h);
      const config = { followUpReply: true, replyFooterSession: enabled };
      scope.getBot = () => ({ config });
      scope.buildCanonicalFinalReplyCard = buildCanonicalFinalReplyCard;
      scope.FINAL_OUTPUT_RETRY_BACKOFF_MS = [0, 40];
      scope.deliverWithRetry = loadWorkerPoolFunction('deliverWithRetry', scope);
      if (missing) scope.ds.session.sessionId = undefined;
      scope.scopedReply.mockImplementationOnce(async () => {
        // The card is already frozen into backgroundState.snapshot by now; flip
        // the live preference (and restore the session id for the missing case)
        // before the retry so a non-frozen rebuild would change the card.
        config.replyFooterSession = next;
        scope.ds.session.sessionId = h.scope.sessionId;
        throw new Error('transient');
      });
      const delivery = handle({ type: 'absorbed_reply', progress: true, backgroundProgress: true, source: 'text',
        turnId: 'om_footer', replyUuid: 'reply-1', answer: 'Progress' });
      await delivery;
      expect(scope.scopedReply).toHaveBeenCalledTimes(2);
      const [first, retry] = scope.scopedReply.mock.calls;
      expect(first[0].includes('sid: ')).toBe(enabled && !missing);
      if (enabled && !missing) expect(first[0]).toContain('sid: sid-back');
      expect(retry[3].uuid).toBe(first[3].uuid);
      expect(retry[0]).toBe(first[0]);
    } finally { h.close(); }
  });

  it.each(['replyFooterEnabled', 'replyFooterBrand', 'replyFooterRecipients'])('respects %s on side replies independently of session display', key => {
    for (const replyFooterSession of [false, true]) {
      const presentation = loadWorkerPoolFunction('auxiliaryReplyPresentation', {
        getBot: () => ({ config: { [key]: false, replyFooterSession } }),
      })({ session: { sessionId: 'a1b2c3d4-rest' } });
      const card = buildBtwReplyCard({ question: 'Q', answer: 'A', brand: 'SIGNATURE', recipientOpenId: 'ou_test', presentation });
      expect(card.includes('SIGNATURE')).toBe(key === 'replyFooterRecipients');
      expect(card.includes('ou_test')).toBe(key === 'replyFooterBrand');
      expect(card.includes('sid: a1b2c3d4')).toBe(replyFooterSession && key !== 'replyFooterEnabled');
    }
  });

  it.each([false, true])('releases an expired preview barrier with the original carrier identity (adopt=%s)', async adoptMode => {
    vi.useFakeTimers();
    const h = rig();
    try {
      const terminals = enableRealFinalEmitter(h);
      h.scope.lastInitConfig.adoptMode = adoptMode;
      h.queue.mark('om_expired', 'Question', Date.now());
      h.append(user('Question'), answer('A full answer'));
      h.tick(); vi.advanceTimersByTime(1000); h.tick();
      const preview = h.scope.send.mock.calls.find(([m]: any[]) => m.type === 'absorbed_reply')![0];
      const daemon = daemonRig(h);
      daemon.scope.scopedReply = vi.fn(async () => { throw new Error('permanent provider failure'); });
      await expect(daemon.handle(preview)).rejects.toThrow('permanent provider failure');
      h.scope.screen = '? for shortcuts'; h.scope.newTask = false;
      h.tick();
      expect(h.scope.send.mock.calls.filter(([m]: any[]) => m.type === 'final_output')).toEqual([]);
      vi.advanceTimersByTime(60_000);
      for (let i=0;i<5;i++) { h.tick(); vi.advanceTimersByTime(1000); }
      h.scope.emitReadyCodexTurns();
      expect(terminals).toContainEqual({ turnId: 'om_expired', status: 'completed' });
      expect(h.scope.send.mock.calls.filter(([m]: any[]) => m.type === 'final_output').map(([m]: any[]) => m))
        .toMatchObject([{ content: 'A full answer', antigravityBackgroundReplyUuid: preview.replyUuid }]);
      const sent = h.scope.send.mock.calls.length;
      for (let i=0;i<30;i++) { vi.advanceTimersByTime(5000); h.tick(); }
      expect(h.scope.send.mock.calls.slice(sent).filter(([m]: any[]) => m.type === 'absorbed_reply')).toEqual([]);
    } finally { h.close(); }
  });

  it('keeps durable skipped authoritative when the old POST completes after transport is disabled', async () => {
    vi.useFakeTimers();
    const h = rig();
    try {
      const terminals = enableRealFinalEmitter(h);
      const daemon = daemonRig(h);
      h.queue.mark('om_late', 'Question', Date.now()); h.append(user('Question'), answer('A full answer'));
      h.tick(); vi.advanceTimersByTime(1000); h.tick();
      const preview = h.scope.send.mock.calls.at(-1)![0];
      const post = daemon.scope.scopedReply;
      let release!: () => void;
      daemon.scope.scopedReply = vi.fn(async (...args: any[]) => {
        const messageId = await post(...args);
        await new Promise<void>(resolve => { release = resolve; });
        return messageId;
      });
      const late = daemon.handle(preview);
      for (let i=0;i<4;i++) await Promise.resolve();
      expect(daemon.provider.size).toBe(1);
      Object.assign(daemon.scope, {
        getBot: () => ({ config: { apiOnly: true } }),
        isDutyTurn: () => false, isDutyOwnerTurn: () => false,
        isSilentMessageListenerSession: () => false, larkTransportEnabled,
      });
      daemon.scope.managedAuxUiSuppressed = loadWorkerPoolClosure('managedAuxUiSuppressed', daemon.scope);
      vi.advanceTimersByTime(5000); h.tick(); await daemon.handle(h.scope.send.mock.calls.at(-1)![0]);
      expect(daemon.receipts.at(-1)).toMatchObject({ type: 'absorbed_reply_skipped' });
      release(); await expect(late).rejects.toThrow(/ownership changed/);
      const identity = { turnId: preview.turnId, chatId: 'oc_test', rootMessageId: 'om_root', text: preview.answer };
      expect(readAntigravityBackgroundDelivery(h.receiptPath, identity)?.status).toBe('skipped');
      expect(h.scope.antigravityBackgroundReplyPreview.hasAcknowledgedText({ turnId: preview.turnId }, preview.answer, Date.now(), identity)).toBe(false);
      h.scope.screen = '? for shortcuts'; h.scope.newTask = false;
      for (let i=0;i<4;i++) { vi.advanceTimersByTime(1000); h.tick(); }
      h.scope.emitReadyCodexTurns();
      expect(terminals).toContainEqual({ turnId: 'om_late', status: 'completed' });
      expect(h.scope.send.mock.calls.map(([m]: any[]) => m).filter((m: any) => m.type === 'final_output')).toMatchObject([{ content: 'A full answer' }]);
    } finally { h.close(); }
  });

  it('replays both carriers with stable keys when a long preview restarts after its card POST', async () => {
    vi.useFakeTimers();
    const h = rig();
    try {
      const body = 'Complete report body with enough content to require a file.';
      const markedAt = Date.now();
      h.queue.mark('om_long', 'Question', markedAt); h.append(user('Question'), answer(body));
      h.tick(); vi.advanceTimersByTime(1000); h.tick();
      const preview = h.scope.send.mock.calls.at(-1)![0];
      const daemon = daemonRig(h);
      const configureFile = (scope: Record<string, any>) => Object.assign(scope, {
        ABSORBED_REPLY_MAX_CHARS: 10, truncateUtf16WellFormed: (s: string, n: number) => s.slice(0,n),
        tr: () => 'truncated', localAddressContextForBot: () => ({}),
        prepareReplyFile: async () => ({ bytes: Buffer.from(body) }), uploadFile: async () => 'file-key',
      });
      configureFile(daemon.scope);
      let release!: () => void;
      const post = daemon.scope.scopedReply;
      daemon.scope.scopedReply = vi.fn(async (...args: any[]) => {
        if (args[1] === 'file') await new Promise<void>(resolve => { release = resolve; });
        return post(...args);
      });
      const pending = daemon.handle(preview);
      for (let i=0;i<8;i++) await Promise.resolve();
      expect(daemon.provider.size).toBe(1);
      expect(daemon.receipts).toEqual([]);
      expect(readAntigravityBackgroundDelivery(h.receiptPath, { turnId: preview.turnId, chatId: 'oc_test', rootMessageId: 'om_root', text: body })?.status).toBe('pending');
      const restored = rig(h.root);
      const terminals = enableRealFinalEmitter(restored);
      const restartedDaemon = daemonRig(restored, daemon.provider);
      configureFile(restartedDaemon.scope);
      restored.scope.screen = '? for shortcuts'; restored.scope.newTask = false;
      restored.queue.restorePendingTurns([{ turnId: 'om_long', fingerprint: 'Question', markTimeMs: markedAt, jsonlPath: h.path, offsetAtMark: 0 }]);
      restored.append();
      let sentIndex = 0;
      for (let n=0;n<5;n++) {
        vi.advanceTimersByTime(5000); restored.tick();
        for (const [message] of restored.scope.send.mock.calls.slice(sentIndex)) if (message.type === 'absorbed_reply') await restartedDaemon.handle(message);
        sentIndex = restored.scope.send.mock.calls.length;
      }
      release(); await pending;
      restored.scope.emitReadyCodexTurns();
      expect(daemon.provider.size).toBe(2);
      expect(terminals).toContainEqual({ turnId: 'om_long', status: 'completed' });
      expect(restored.scope.send.mock.calls.map(([m]: any[]) => m).filter((m: any) => m.type === 'final_output')).toEqual([]);
    } finally { h.close(); }
  });

  it('settles after transport is disabled between a pending POST and its retry', async () => {
    vi.useFakeTimers();
    const h = rig();
    try {
      const terminals = enableRealFinalEmitter(h);
      const daemon = daemonRig(h);
      h.queue.mark('om_disable', 'Question', Date.now()); h.append(user('Question'), answer('A full answer'));
      h.tick(); vi.advanceTimersByTime(1000); h.tick();
      const preview = h.scope.send.mock.calls.at(-1)![0];
      daemon.scope.scopedReply = vi.fn(async () => { throw new Error('network failure before POST'); });
      await expect(daemon.handle(preview)).rejects.toThrow('network failure');
      expect(readAntigravityBackgroundDelivery(h.receiptPath, { turnId: preview.turnId, chatId: 'oc_test', rootMessageId: 'om_root', text: preview.answer })?.status).toBe('pending');
      Object.assign(daemon.scope, {
        getBot: () => ({ config: { apiOnly: true } }),
        isDutyTurn: () => false, isDutyOwnerTurn: () => false,
        isSilentMessageListenerSession: () => false, larkTransportEnabled,
      });
      daemon.scope.managedAuxUiSuppressed = loadWorkerPoolClosure('managedAuxUiSuppressed', daemon.scope);
      vi.advanceTimersByTime(5000); h.tick();
      await daemon.handle(h.scope.send.mock.calls.at(-1)![0]);
      expect(daemon.receipts.at(-1)).toMatchObject({ type: 'absorbed_reply_skipped' });
      h.scope.screen = '? for shortcuts'; h.scope.newTask = false;
      for (let n=0;n<10;n++) { vi.advanceTimersByTime(5000); h.tick(); }
      h.scope.emitReadyCodexTurns();
      expect(terminals).toContainEqual({ turnId: 'om_disable', status: 'completed' });
    } finally { h.close(); }
  });

  it('settles an API-only turn when daemon intentionally suppresses auxiliary previews', async () => {
    vi.useFakeTimers();
    const h = rig();
    try {
      const terminals = enableRealFinalEmitter(h);
      const receipts: any[] = [];
      const daemonScope: Record<string, any> = {
        ownsLifecycleMutation: () => true,
        ds: { session: { sessionId: 'sid-background', rootMessageId: 'om_root', promptInjection: 'none' }, larkAppId: 'api_bot', chatId: 'oc_test' },
        config: { session: { dataDir: h.root } }, antigravityBackgroundDeliveryPath, skipAntigravityBackgroundDelivery, bridgePostText,
        getBot: () => ({ config: { apiOnly: true, followUpReply: false } }),
        effectiveCliId: 'antigravity',
        isAntigravityBackgroundReply, isAntigravityOrdinaryProgress,
        isDutyTurn: () => false, isDutyOwnerTurn: () => false,
        isSilentMessageListenerSession: () => false, larkTransportEnabled,
        logger: { debug: () => {}, warn: () => {}, error: () => {}, info: () => {} }, t: 'api-test',
        worker: { killed: false, send: (m: any) => receipts.push(m) },
      };
      daemonScope.managedAuxUiSuppressed = loadWorkerPoolClosure('managedAuxUiSuppressed', daemonScope);
      const handlePreview = loadWorkerPoolMessageHandlers(['absorbed_reply'], daemonScope, true);
      h.queue.mark('om_api', 'Question', Date.now()); h.append(user('Question'), answer('API answer'));
      h.tick(); vi.advanceTimersByTime(1000); h.tick();
      const preview = h.scope.send.mock.calls.at(-1)![0];
      expect(preview).toMatchObject({ type: 'absorbed_reply' });
      await handlePreview(preview);
      expect(receipts).toMatchObject([{ type: 'absorbed_reply_skipped', turnId: 'om_api' }]);
      const skip = loadWorkerMessageHandler('absorbed_reply_skipped', h.scope);
      await skip(receipts[0]);
      h.scope.screen = '? for shortcuts'; h.scope.newTask = false;
      for (let n=0;n<30;n++) {
        vi.advanceTimersByTime(5000); h.tick();
        const msg = h.scope.send.mock.calls.at(-1)![0];
        if (msg.type === 'absorbed_reply') await handlePreview(msg);
      }
      h.scope.emitReadyCodexTurns();
      expect(terminals).toContainEqual({ turnId: 'om_api', status: 'completed' });
    } finally { h.close(); }
  });

  it('keeps late A receipts from acknowledging B when a new input arrives during retry', () => {
    vi.useFakeTimers();
    const h = rig();
    try {
      h.queue.mark('om_A', 'A', Date.now()); h.append(user('A'), answer('Answer A'));
      h.tick(); vi.advanceTimersByTime(1000); h.tick();
      const a = h.scope.send.mock.calls.at(-1)![0];
      h.queue.mark('om_B', 'B', Date.now()); h.append(user('B'), answer('Answer B'));
      h.tick(); vi.advanceTimersByTime(6000); h.tick();
      const b = h.scope.send.mock.calls.at(-1)![0];
      expect(b).toMatchObject({ turnId: 'om_B', answer: 'Answer B' });
      h.scope.antigravityBackgroundReplyPreview.acknowledge(a.turnId, a.dispatchAttempt, a.replyUuid);
      h.scope.screen = '? for shortcuts'; h.scope.newTask = false;
      h.tick(); vi.advanceTimersByTime(6000); h.tick();
      expect(h.queue.peek().find(t => t.turnId === 'om_B')?.finalText).toBeUndefined();
      expect(h.scope.send.mock.calls.at(-1)![0]).toMatchObject({ turnId: 'om_B', replyUuid: b.replyUuid });
    } finally { h.close(); }
  });

  it('does not retry an interrupted candidate after cancellation and a late ack', () => {
    vi.useFakeTimers();
    const h = rig();
    try {
      Object.defineProperty(h.scope, 'structuredBridgeDriverState', { get: () => h.scope.state, set: value => { h.scope.state = value; } });
      h.scope.clearAntigravityTranscriptTurnState = clearAntigravityTranscriptTurnState;
      h.queue.mark('om_cancel', 'Question', Date.now()); h.append(user('Question'), answer('Answer before cancel'));
      h.tick(); vi.advanceTimersByTime(1000); h.tick();
      const preview = h.scope.send.mock.calls.at(-1)![0];
      expect(preview).toMatchObject({ type: 'absorbed_reply' });
      h.scope.antigravityObservedWorkingOwner = h.queue.peek()[0];
      h.scope.screen = '⎿ Interrupted · What should Antigravity CLI do instead?\n>\n────────\n? for shortcuts';
      expect(isAntigravityInterruptedScreen(h.scope.screen)).toBe(true);
      h.tick();
      expect(h.scope.state.provisionalFinal).toBeUndefined();
      h.scope.antigravityBackgroundReplyPreview.acknowledge(preview.turnId, preview.dispatchAttempt, preview.replyUuid);
      vi.advanceTimersByTime(10000); h.tick();
      expect(h.scope.send).toHaveBeenCalledTimes(1);
      expect(h.queue.drainEmittable()).toMatchObject([{ turnId: 'om_cancel', terminalErrorCode: 'antigravity_interrupted' }]);
    } finally { h.close(); }
  });

  it('delivers a changed callback final while an older preview is still unacknowledged', () => {
    vi.useFakeTimers();
    const h = rig();
    try {
      const terminals = enableRealFinalEmitter(h);
      h.queue.mark('om_callback', 'Question', Date.now()); h.append(user('Question'), answer('Interim answer'));
      h.tick(); vi.advanceTimersByTime(1000); h.tick();
      expect(h.scope.send.mock.calls.at(-1)![0]).toMatchObject({ answer: 'Interim answer' });
      h.append({ type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>\n[Message] sender=native/task-watcher content=Task finished\n</SYSTEM_MESSAGE>' }, answer('Final callback answer'));
      h.scope.screen = '? for shortcuts'; h.scope.newTask = false;
      for (let n=0;n<4;n++) { vi.advanceTimersByTime(1000); h.tick(); }
      h.scope.emitReadyCodexTurns();
      expect(h.scope.send.mock.calls.map(([m]: any[]) => m).filter((m: any) => m.type === 'final_output')).toMatchObject([{ content: 'Final callback answer' }]);
      expect(terminals).toContainEqual({ turnId: 'om_callback', status: 'completed' });
    } finally { h.close(); }
  });

  it('delivers footer preview once then settles without duplicate in live worker', () => {
    vi.useFakeTimers();
    const h = rig();
    try {
      const terminals = enableRealFinalEmitter(h);
      h.queue.mark('om_footer', 'Question', Date.now());
      h.append(user('Question'), answer('A full answer'));
      h.tick(); vi.advanceTimersByTime(1000); h.tick();
      const preview = h.scope.send.mock.calls[0]?.[0];
      expect(preview).toMatchObject({ type: 'absorbed_reply', answer: 'A full answer' });
      h.scope.antigravityBackgroundReplyPreview.acknowledge(preview.turnId, preview.dispatchAttempt, preview.replyUuid);
      h.scope.screen = '? for shortcuts'; h.scope.newTask = false;
      for (let n = 0; n < 4; n++) { vi.advanceTimersByTime(1000); h.tick(); }
      h.scope.emitReadyCodexTurns();
      expect(h.scope.send.mock.calls.map(([m]: any[]) => m).filter((m: any) => m.type === 'final_output')).toEqual([]);
      expect(terminals).toContainEqual({ turnId: 'om_footer', status: 'completed' });
    } finally { h.close(); }
  });

  it.each(['pending-before-post', 'pending-after-post', 'delivered-before-ack'] as const)('recovers daemon journal boundary %s without a duplicate card/final', async (boundary) => {
    vi.useFakeTimers();
    const h = rig();
    try {
      const markedAt = Date.now();
      h.queue.mark('om_footer', 'Question', markedAt); h.append(user('Question'), answer('A full answer'));
      h.tick(); vi.advanceTimersByTime(1000); h.tick();
      const preview = h.scope.send.mock.calls[0]![0];
      const daemon = daemonRig(h);
      let release!: () => void;
      let original: Promise<any> | undefined;
      if (boundary === 'delivered-before-ack') {
        daemon.scope.worker.killed = true;
        await daemon.handle(preview);
      } else {
        const post = daemon.scope.scopedReply;
        daemon.scope.scopedReply = vi.fn(async (...args: any[]) => {
          if (boundary === 'pending-after-post') await post(...args);
          await new Promise<void>(resolve => { release = resolve; });
          return post(...args);
        });
        original = daemon.handle(preview);
        await Promise.resolve();
      }
      const identity = { turnId: preview.turnId, chatId: 'oc_test', rootMessageId: 'om_root', text: preview.answer };
      expect(readAntigravityBackgroundDelivery(h.receiptPath, identity)?.status).toBe(boundary === 'delivered-before-ack' ? 'delivered' : 'pending');
      const restored = rig(h.root);
      const terminals = enableRealFinalEmitter(restored);
      const restartedDaemon = daemonRig(restored, daemon.provider);
      restored.scope.screen = '? for shortcuts'; restored.scope.newTask = false;
      restored.queue.restorePendingTurns([{ turnId: 'om_footer', fingerprint: 'Question', markTimeMs: markedAt, jsonlPath: h.path, offsetAtMark: 0 }]);
      restored.append();
      for (let n = 0; n < 5; n++) {
        vi.advanceTimersByTime(5000); restored.tick();
        for (const [message] of restored.scope.send.mock.calls.splice(0)) if (message.type === 'absorbed_reply') {
          expect(message.replyUuid).toBe(preview.replyUuid);
          await restartedDaemon.handle(message);
        }
      }
      if (original) { release(); await original; }
      restored.scope.emitReadyCodexTurns();
      expect(terminals).toContainEqual({ turnId: 'om_footer', status: 'completed' });
      expect(daemon.provider.size).toBe(1);
      expect(restored.scope.send.mock.calls.map(([m]: any[]) => m).filter((m: any) => m.type === 'final_output')).toEqual([]);
    } finally { h.close(); }
  });

  it('forwards a preserved final at settlement before a delayed hot-off skip inside the preview retry window, while suppressing when final botmux send landed', async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const h = rig();
    try {
      const terminals = enableRealFinalEmitter(h);
      h.scope.replyDeliveryMode = () => 'send';
      h.scope.lastInitConfig.followUpReply = true;
      const daemon = daemonRig(h);
      const conclusion = 'PRE_WAKEUP_CONCLUSION_5232: all checks and evidence are complete.';
      const cleanup = 'Short cleanup note.';
      h.queue.mark('om_reverse_skip_race', 'Question', Date.now());
      h.append(user('Question'), running, answer(conclusion));
      h.tick();
      vi.advanceTimersByTime(1000);
      h.tick();
      const speculative = h.scope.send.mock.calls.map(([m]: any[]) => m)
        .find((m: any) => m.type === 'absorbed_reply');
      expect(speculative).toMatchObject({ answer: conclusion, backgroundProgress: true });
      expect(speculative.antigravityPreservedFinal).toBeUndefined();

      // The daemon has not processed the speculative IPC yet. The live switch
      // turns off and the wakeup arrives. The worker holds the preservation
      // candidate until settlement, then emits it inside the <5s retry window
      // when no `botmux send --response-kind final` occurred.
      h.scope.followUpReplyLive = false;
      daemon.scope.getBot = () => ({ config: { cliId: 'antigravity', replyDelivery: 'send', followUpReply: false } });
      h.append(
        { type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>\n[Message] sender=native/task-watcher content=Task finished\n</SYSTEM_MESSAGE>' },
        answer(cleanup),
      );
      expect(h.scope.send.mock.calls.filter(([m]: any[]) => m.type === 'absorbed_reply')).toHaveLength(1);

      h.scope.screen = '? for shortcuts';
      h.scope.newTask = false;
      for (let n = 0; n < 3; n++) { vi.advanceTimersByTime(500); h.tick(); }
      h.scope.emitReadyCodexTurns();
      const frames = h.scope.send.mock.calls.map(([m]: any[]) => m)
        .filter((m: any) => m.type === 'absorbed_reply');
      expect(frames).toHaveLength(2);
      expect(frames[1]).toMatchObject({
        answer: conclusion,
        replyUuid: speculative.replyUuid,
        antigravityPreservedFinal: true,
      });

      await daemon.handle(speculative);
      await daemon.handle(frames[1]);
      expect(daemon.receipts.map((m: any) => m.type)).toEqual([
        'absorbed_reply_skipped', 'absorbed_reply_delivered',
      ]);
      expect(daemon.scope.scopedReply).toHaveBeenCalledTimes(1);
      expect(daemon.provider.size).toBe(1);
      const finalFrames = h.scope.send.mock.calls.map(([m]: any[]) => m)
        .filter((m: any) => m.type === 'final_output');
      expect(finalFrames).toMatchObject([{ content: cleanup }]);
      expect(terminals).toContainEqual({ turnId: 'om_reverse_skip_race', status: 'completed' });

      // Twin probe: same hot-off race, except the model DID deliver its answer
      // via `botmux send --response-kind final` after wakeup. Neither the
      // skipped speculative card nor the deferred wakeup placeholder may post.
      h.scope.send.mockClear();
      daemon.receipts.length = 0;
      daemon.provider.clear();
      daemon.scope.scopedReply.mockClear();
      h.scope.followUpReplyLive = true;
      daemon.scope.getBot = () => ({ config: { cliId: 'antigravity', replyDelivery: 'send', followUpReply: true } });
      h.scope.screen = '>\n────────\n? for shortcuts · 1 task(s) · /tasks';
      h.scope.newTask = true;
      vi.advanceTimersByTime(1000);
      const markedAt2 = Date.now();
      h.queue.mark('om_reverse_skip_race_sent', 'Question 2', markedAt2);
      h.append(user('Question 2'), running, answer('Waiting for task-99 to complete.'));
      h.tick();
      vi.advanceTimersByTime(1000);
      h.tick();
      const speculative2 = h.scope.send.mock.calls.map(([m]: any[]) => m)
        .find((m: any) => m.type === 'absorbed_reply');
      expect(speculative2).toMatchObject({ answer: 'Waiting for task-99 to complete.', backgroundProgress: true });
      h.scope.followUpReplyLive = false;
      daemon.scope.getBot = () => ({ config: { cliId: 'antigravity', replyDelivery: 'send', followUpReply: false } });
      await daemon.handle(speculative2);
      expect(daemon.receipts.map((m: any) => m.type)).toEqual(['absorbed_reply_skipped']);
      h.markers([{
        sessionId: h.scope.sessionId,
        turnId: 'om_reverse_skip_race_sent',
        responseKind: 'final',
        messageId: 'om_explicit_final_99',
        sentAtMs: Date.now(),
        deliveryKind: 'current_session_send',
        targetChatId: 'oc_test',
        targetRootMessageId: 'om_root',
      }]);
      h.append(
        { type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>\n[Message] sender=native/task-watcher content=Task finished\n</SYSTEM_MESSAGE>' },
        answer('BOTMUX_NOTHING_TO_SEND'),
      );
      h.scope.screen = '? for shortcuts';
      h.scope.newTask = false;
      for (let n = 0; n < 3; n++) { vi.advanceTimersByTime(500); h.tick(); }
      h.scope.emitReadyCodexTurns();
      expect(h.scope.send.mock.calls.filter(([m]: any[]) => m.type === 'absorbed_reply')).toHaveLength(1);
      expect(h.scope.send.mock.calls.filter(([m]: any[]) => m.type === 'final_output')).toEqual([]);
      expect(daemon.provider.size).toBe(0);
      expect(terminals).toContainEqual({ turnId: 'om_reverse_skip_race_sent', status: 'completed' });
    } finally { h.close(); }
  });

  it('suppresses a superseded host waiting placeholder when exact host final send lands, and preserves it when unsent', () => {
    vi.useFakeTimers({ now: 2_000_000 });
    const h = rig();
    try {
      const terminals = enableRealFinalEmitter(h);
      h.scope.replyDeliveryMode = () => 'send';
      h.scope.lastInitConfig.followUpReply = false;
      const hostMarkedAt = Date.now();
      h.queue.mark('om_superseded_host_sent', 'Start long query', hostMarkedAt);
      h.append(user('Start long query'), running, answer('Waiting for task-34 to complete.'));
      vi.advanceTimersByTime(1000);
      const followMarkedAt = Date.now();
      h.queue.mark('om_superseded_followup_sent', 'Also check queue 2', followMarkedAt);
      // Folded follow-up arrives while task-34 is still pending -> emits preservedFinal + antigravity_turn_superseded.
      h.append(user('Also check queue 2'));
      expect(h.scope.send).not.toHaveBeenCalled();

      // Host finishes and delivers its exact final receipt after followMarkedAt.
      vi.advanceTimersByTime(500);
      h.markers([
        {
          sessionId: h.scope.sessionId,
          turnId: 'om_superseded_host_sent',
          responseKind: 'final',
          messageId: 'om_host_final_receipt',
          sentAtMs: Date.now(),
          deliveryKind: 'current_session_send',
          targetChatId: 'oc_test',
          targetRootMessageId: 'om_root',
        },
        {
          sessionId: h.scope.sessionId,
          turnId: 'om_superseded_followup_sent',
          responseKind: 'final',
          messageId: 'om_followup_final_receipt',
          sentAtMs: Date.now() + 10,
          deliveryKind: 'current_session_send',
          targetChatId: 'oc_test',
          targetRootMessageId: 'om_root',
        },
      ]);
      h.append(answer('BOTMUX_NOTHING_TO_SEND'));
      h.scope.screen = '? for shortcuts';
      h.scope.newTask = false;
      for (let n = 0; n < 3; n++) { vi.advanceTimersByTime(500); h.tick(); }
      h.scope.emitReadyCodexTurns();
      // Both exact final receipts suppress every visible placeholder/final.
      // The surviving follow-up separately settles the folded host's ordinary
      // accepted-input obligation; that internal IPC must be exact and unique.
      expect(h.scope.send).toHaveBeenCalledExactlyOnceWith({
        type: 'turn_input_superseded',
        turnId: 'om_superseded_host_sent',
        reason: 'bridge_head_of_line_dropped',
      });
      expect(terminals).toContainEqual({ turnId: 'om_superseded_host_sent', status: 'completed' });
      expect(terminals).toContainEqual({ turnId: 'om_superseded_followup_sent', status: 'completed' });
    } finally { h.close(); }
  });

  it('does not duplicate acknowledged footer preview for a Lark-originated adopt turn', () => {
    vi.useFakeTimers();
    const h = rig();
    try {
      h.scope.lastInitConfig.adoptMode = true;
      const terminals = enableRealFinalEmitter(h);
      h.queue.mark('om_adopt', 'Question', Date.now());
      h.append(user('Question'), answer('A full answer'));
      h.tick(); vi.advanceTimersByTime(1000); h.tick();
      const preview = h.scope.send.mock.calls[0]?.[0];
      expect(preview).toMatchObject({ type: 'absorbed_reply', answer: 'A full answer' });
      h.scope.antigravityBackgroundReplyPreview.acknowledge(preview.turnId, preview.dispatchAttempt, preview.replyUuid);
      h.scope.screen = '? for shortcuts'; h.scope.newTask = false;
      for (let n = 0; n < 4; n++) { vi.advanceTimersByTime(1000); h.tick(); }
      h.scope.emitReadyCodexTurns();
      expect(terminals).toContainEqual({ turnId: 'om_adopt', status: 'completed' });
      expect(h.scope.send.mock.calls.map(([m]: any[]) => m).filter((m: any) => m.type === 'final_output')).toEqual([]);
    } finally { h.close(); }
  });
});
