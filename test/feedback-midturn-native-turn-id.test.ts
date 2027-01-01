import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { drainPiTranscript, resetPiPendingTurnState } from '../src/services/pi-transcript.js';
import { drainCodexRollout } from '../src/services/codex-transcript.js';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import { isAuthoritativeStructuredTranscriptTurn } from '../src/services/submit-confirmation.js';
import {
  readSessionTurnNativeAnchor,
  recordSessionTurnInput,
  stageSessionTurnInbound,
  updateSessionTurnNativeAnchor,
} from '../src/services/session-turns.js';
import {
  lookupTurnNativeTurnId,
  lookupTurnNativeSessionId,
  publishObservedTurnNativeAnchor,
  rememberTurnNativeTurnId,
  rememberTurnNativeSessionId,
  type TurnNativeAnchorMessage,
} from '../src/core/turn-native-anchor.js';
import { recordRelayedTurnDelivery } from '../src/core/relayed-turn-delivery.js';
import { SkillFeedbackStore } from '../src/services/skill-feedback-store.js';
import { FeedbackExtensionStore } from '../src/services/feedback-extension-store.js';
import { normalizeFeedbackHook } from '../src/services/feedback-hook-config.js';
import type { HookEvent } from '../src/services/feedback-hook-runner.js';
import { reconcileFeedbackSurfaces } from '../src/services/feedback-extension-runtime.js';
import {
  __testOnly_reopenTurnTerminalAdmission,
  drainTurnTerminalQueue,
  enqueueTurnTerminal,
  persistTurnTerminal,
} from '../src/services/turn-completion-events.js';
import { beginFeedbackMaintenance, freezeFeedbackSource } from '../src/services/feedback-maintenance.js';
import { createFeedbackSnapshot, feedbackRows, workingFeedbackSnapshot } from '../src/services/feedback-snapshot.js';
import { ensurePostgresFeedbackSchema } from '../src/services/feedback-postgres-schema.js';
import { openPostgresFeedbackStore } from '../src/services/feedback-postgres-store.js';
import { feedbackSupabaseSchemaSql } from '../src/services/feedback-supabase-schema.js';
import { SessionContractStore } from '../src/services/session-contract-store.js';
import { SessionController } from '../src/core/session-controller.js';
import { WorkerSessionEventScope } from '../src/services/session-event-scope.js';
import { SessionEventGateway } from '../src/core/session-event-gateway.js';
import { contractTerminalStatus } from '../src/services/session-contract.js';
import { TurnTerminalDeduper } from '../src/services/turn-terminal-deduper.js';
import { TurnExecutionClock } from '../src/services/turn-execution-clock.js';
import { BackgroundTaskTracker } from '../src/services/claude-transcript.js';
import {
  BRIDGE_NOTHING_TO_SEND_SENTINEL,
  attributableBridgeReplyMarkers,
  bridgeGateInputForTurn,
  bridgePostText,
  composeFailedBridgeFallbackContent,
  isBridgeNothingToSendFinal,
  shouldSuppressStructuredFallback,
  structuredFallbackKind,
} from '../src/services/bridge-fallback-gate.js';
import { isModelRemovalAbort, modelRemovalReceiptKey } from '../src/core/model-removal-interrupt.js';

const tempDirs: string[] = [];
const piPaths: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  __testOnly_reopenTurnTerminalAdmission();
  for (const path of piPaths.splice(0)) resetPiPendingTurnState(path);
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function buildEmitTurnTerminalHarness(sessionId: string, sent: any[]) {
  const clock = new TurnExecutionClock();
  clock.start('om_pi_turn_1', undefined, 1_700_000_000_800);
  clock.start('om_codex_turn_1', undefined, 1_700_000_000_900);
  const scope: Record<string, any> = {
    sessionId,
    workerSessionEventScope: undefined,
    turnInactivityWatchdog: undefined,
    protectedMcpTurnLifetime: undefined,
    traexQuotaPending: undefined,
    traexModelAccessSwitchNotice: undefined,
    localPassthroughTurnTracker: undefined,
    cancelSubmitFailureChainForTerminal: vi.fn(),
    submitFailureChains: undefined,
    cliSpawnGeneration: 1,
    contractTerminalStatus,
    emittedTurnTerminals: new TurnTerminalDeduper(),
    turnExecutionClock: clock,
    queuedActivationReceipts: undefined,
    lastTurnFailureSurfacedAtMs: 0,
    traexAutoModelController: undefined,
    queuedTypeAheadTurns: [],
    turnTerminalEmitted: () => false,
    backgroundAuthorityHold: undefined,
    kimiActivityObserver: undefined,
    thinkingTurn: undefined,
    captureTurnFailureDiagnostics: false,
    turnFailedWithoutOutput: () => false,
    backgroundTaskTracker: new BackgroundTaskTracker(),
    foldBackgroundUpdatesEnabled: () => false,
    lastInitConfig: { adoptMode: false, apiOnly: false },
    daemonCotHoldMayBeActive: false,
    directSubmitBindingTracker: undefined,
    activeNativeWakeEpisodeId: undefined,
    currentBotmuxTurnId: undefined,
    currentBotmuxDispatchAttempt: undefined,
    usageLimitTracker: undefined,
    send: (msg: any) => { sent.push(msg); },
    log: vi.fn(),
    codexBridgeQueue: { dropPendingTurn: () => false },
    releaseActiveTurnAuthority: () => true,
    scheduleConsumedQueuedTurnAdvance: vi.fn(),
    retireTerminatedQueuedTurn: vi.fn(),
    terminalReleasesDurableTurn: () => false,
    remoteRunnerRecoveredTurnInFlight: false,
    sandboxRelayCapability: null,
    completeManagedTurnOriginRevocation: vi.fn(),
    flushPending: vi.fn(),
    maybeArmTurnTerminalReadyRecovery: vi.fn(),
    scheduleBackendExitIdleFallback: vi.fn(),
    handleTurnTerminalPostEmit: vi.fn(),
    clearActiveTurnFailureDiagnostics: vi.fn(),
    retireTurnReplyDeliveryOrigin: vi.fn(),
  };
  return {
    scope,
    emitTurnTerminal: loadWorkerFunction<(...args: any[]) => void>('emitTurnTerminal', scope),
  };
}

async function runFeedbackRevisedHookCheck(dataDir: string, appId: string, platformMessageId: string): Promise<HookEvent> {
  const source = await SkillFeedbackStore.open(dataDir);
  const extensions = await FeedbackExtensionStore.open(dataDir);
  try {
    source.recordFeedback({
      platform: 'lark',
      platformAppId: appId,
      platformMessageId,
      operatorSubjectId: 'on_operator_1',
      result: 'helpful',
      semantic: 'positive',
      callbackKey: `cb_${platformMessageId}`,
    });
    const hook = normalizeFeedbackHook({
      id: 'obs-hook',
      version: 1,
      protocolVersion: 1,
      hostId: 'host-1',
      command: [process.execPath, '-e', 'process.exit(0)'],
      cwd: process.cwd(),
      allowedBotAppIds: [appId],
      allowedChatIds: ['*'],
      allowedActionIds: [],
      timeoutMs: 3000,
      concurrency: 1,
      envRefs: {},
      enabled: true,
    });
    await reconcileFeedbackSurfaces({
      appId,
      sourceKey: 'src',
      source,
      extensions,
      now: Date.now,
      send: async () => { throw new Error('unexpected send'); },
      answerUrl: () => 'https://example.com',
      removeInline: async () => {},
      config: {
        version: 1,
        hostId: 'host-1',
        templates: [],
        actions: [],
        presentations: {},
        hooks: [hook],
        subscriptions: [{ id: 'sub-all', appId, chatId: '*', buttonKey: '*', hookId: 'obs-hook' }],
      },
    });
    const jobs = extensions.jobsForApp(appId);
    const matching = jobs.find(j => (j.payload.event as HookEvent).answer?.messageIds?.[0] === platformMessageId);
    expect(matching).toBeDefined();
    return matching!.payload.event as HookEvent;
  } finally {
    extensions.close();
    source.close();
  }
}

describe('Mid-turn nativeTurnId wiring for Pi and ordinary Codex', () => {
  it('Pi mid-turn botmux send -> BOTMUX_NOTHING_TO_SEND populates turns.sqlite, daemon cache, deliveries.native_turn_id, and feedback.revised execution.nativeTurnId without manual seeding', async () => {
    const dataDir = tempDir('botmux-pi-midturn-');
    const prevDataDir = process.env.SESSION_DATA_DIR;
    process.env.SESSION_DATA_DIR = dataDir;
    const sessionId = '11111111-1111-4111-8111-111111111111';
    const nativeSessionId = '22222222-2222-4222-8222-222222222222';
    const turnId = 'om_pi_turn_1';
    const piFile = join(dataDir, `2026-12-24_${nativeSessionId}.jsonl`);
    piPaths.push(piFile);

    try {
      // 1. Real daemon inbound staging + worker input record (NO cliEntryId pre-seeded!).
      stageSessionTurnInbound(dataDir, sessionId, turnId, {
        via: 'lark',
        messageId: turnId,
        text: 'Please summarize the deployment status',
        placement: { kind: 'topic', rootMessageId: 'om_root_pi' },
      });
      recordSessionTurnInput({
        dataDir,
        sessionId,
        turnId,
        input: 'Please summarize the deployment status',
        cliId: 'pi',
        cliSessionId: nativeSessionId,
      });
      expect(readSessionTurnNativeAnchor(dataDir, sessionId, turnId)?.cliEntryId).toBeUndefined();

      // 2. Wire real CodexBridgeQueue -> real observeAuthoritativeStructuredTurnStart.
      const sentIpc: any[] = [];
      const ackSpy = vi.fn();
      const daemonSession: any = {
        larkAppId: 'app_pi',
        chatId: 'oc_chat_pi',
        cliVersion: '1.3.0',
        managedTurnOrigin: { turnId },
        session: {
          sessionId,
          status: 'active',
          cliId: 'pi',
          cliSessionId: nativeSessionId,
          rootMessageId: 'om_root_pi',
          model: 'pi-model',
          reasoningEffort: 'medium',
        },
      };
      const queue = new CodexBridgeQueue(() => 1_700_000_000_500);
      const workerScope: Record<string, any> = {
        startupNativeInputSeen: false,
        sessionId,
        cliSpawnGeneration: 1,
        currentBotmuxTurnId: turnId,
        currentBotmuxDispatchAttempt: undefined,
        lastInitConfig: { cliId: 'pi', adoptMode: false },
        codexRpcEngine: undefined,
        inputDeliveryObservedCliSessionId: nativeSessionId,
        codexBridgeRolloutPath: piFile,
        codexBridgeQueue: queue,
        nativeSessionForkPending: () => false,
        turnTerminalEmitted: () => false,
        inflightInputs: { onTurnStarted: vi.fn() },
        queuedActivationReceipts: {},
        isAuthoritativeStructuredTranscriptTurn,
        inputDeliveryEvidence: { observeAuthoritativeReceipt: vi.fn() },
        acknowledgeNativeInputConsumed: ackSpy,
        publishObservedTurnNativeAnchor,
        updateSessionTurnNativeAnchor,
        send: (frame: any) => {
          sentIpc.push(frame);
          if (frame?.type === 'turn_native_anchor') {
            rememberTurnNativeTurnId(daemonSession, frame.turnId, frame.dispatchAttempt, frame.nativeTurnId);
            rememberTurnNativeSessionId(daemonSession, frame.turnId, frame.dispatchAttempt, frame.nativeSessionId);
          }
        },
        log: vi.fn(),
      };
      const observe = loadWorkerFunction<(turn: any, evidence: any) => void>('observeAuthoritativeStructuredTurnStart', workerScope);
      queue.setTurnStartObserver(observe);
      queue.mark(turnId, 'Please summarize the deployment status', 1_700_000_000_000);

      // 3. Mid-turn Pi JSONL contains only session header + opening user entry (no assistant_final yet).
      const lines = [
        JSON.stringify({ type: 'session', id: nativeSessionId, timestamp: '2026-12-24T01:00:00.000Z' }),
        JSON.stringify({
          type: 'message',
          id: 'pi_entry_open_01',
          timestamp: '2026-12-24T01:00:01.000Z',
          message: { role: 'user', content: [{ type: 'text', text: 'Please summarize the deployment status' }] },
        }),
      ];
      writeFileSync(piFile, `${lines.join('\n')}\n`, 'utf8');

      const midDrain = drainPiTranscript(piFile, 0);
      expect(midDrain.events.some(ev => ev.kind === 'user' && ev.nativeTurnId === 'pi_entry_open_01')).toBe(true);
      queue.ingest(midDrain.events);

      // State-machine safety: Pi must NOT invoke acknowledgeNativeInputConsumed.
      expect(ackSpy).not.toHaveBeenCalled();
      expect(sentIpc.some(m => m.type === 'native_input_consumed')).toBe(false);
      expect(sentIpc).toContainEqual({
        type: 'turn_native_anchor',
        turnId,
        nativeTurnId: 'pi_entry_open_01',
        nativeSessionId,
      });

      // Both turns.sqlite (direct cmdSend path) and daemon cache (relayed path) are populated mid-turn!
      expect(readSessionTurnNativeAnchor(dataDir, sessionId, turnId)?.cliEntryId).toBe('pi_entry_open_01');
      expect(lookupTurnNativeTurnId(daemonSession, turnId)).toBe('pi_entry_open_01');
      expect(lookupTurnNativeSessionId(daemonSession, turnId)).toBe(nativeSessionId);

      // 4. Mid-turn `botmux send --response-kind final` (both direct and relayed paths).
      const store = await SkillFeedbackStore.open(dataDir);
      try {
        const directNativeTurnId = readSessionTurnNativeAnchor(dataDir, sessionId, turnId)?.cliEntryId;
        const directDelivery = store.recordTurnDelivery({
          botAppId: 'app_pi',
          sessionId,
          turnId,
          correlationDiscriminator: 'om_pi_direct_send',
          nativeSessionId,
          ...(directNativeTurnId ? { nativeTurnId: directNativeTurnId } : {}),
          platform: 'lark',
          platformAppId: 'app_pi',
          platformMessageId: 'om_pi_direct_send',
          chatId: 'oc_chat_pi',
          topicRootId: 'om_root_pi',
          content: 'Deployment is healthy.',
          cliId: 'pi',
          cliVersion: '1.3.0',
          model: 'pi-model',
          cardMode: 'feedback',
          status: 'delivered',
        });
        expect(directDelivery.nativeTurnId).toBe('pi_entry_open_01');

        const relayed = await recordRelayedTurnDelivery({
          ds: daemonSession,
          body: { messageId: 'om_pi_relayed_send', content: 'Deployment is healthy (relayed).', expectedTurnId: turnId },
          store,
        });
        expect(relayed).toMatchObject({ ok: true, duplicate: false });
        expect(store.findDeliveryByPlatformMessage('lark', 'app_pi', 'om_pi_relayed_send')?.nativeTurnId).toBe('pi_entry_open_01');

        // 5. Turn finishes with BOTMUX_NOTHING_TO_SEND (no final_output persisted, only turn_terminal).
        writeFileSync(
          piFile,
          `${[...lines, JSON.stringify({
            type: 'message',
            id: 'pi_entry_assistant_01',
            timestamp: '2026-12-24T01:00:05.000Z',
            message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: BRIDGE_NOTHING_TO_SEND_SENTINEL }] },
          })].join('\n')}\n`,
          'utf8',
        );
        const endDrain = drainPiTranscript(piFile, midDrain.newOffset);
        queue.ingest(endDrain.events);

        // Drive the REAL emitReadyCodexTurns -> REAL emitTurnTerminal pipeline!
        const terminalIpc: any[] = [];
        const { emitTurnTerminal } = buildEmitTurnTerminalHarness(sessionId, terminalIpc);
        const emitScope: Record<string, any> = {
          codexBridgeQueue: queue,
          workerSessionEventScope: undefined,
          recoverTraexQuotaTurn: () => false,
          universalOutputHandoff: undefined,
          checkpointCodexAdoptRecovery: vi.fn(),
          checkpointStructuredBridgeRecovery: vi.fn(),
          armPostTerminalInputFence: vi.fn(),
          lastInitConfig: { cliId: 'pi', adoptMode: false, chatId: 'oc_chat_pi', rootMessageId: 'om_root_pi' },
          sessionId,
          isExistingAppServerSharedBridge: () => false,
          structuredBridgeIs: (id: string) => id === 'pi',
          zeroPromptTerminalSync: () => false,
          replyDeliveryMode: () => 'send',
          deliveredFinalFailureNoticeSuppressed: () => false,
          readSendMarkers: () => [],
          bridgeGateInputForTurn,
          structuredFallbackKind,
          shouldSuppressStructuredFallback,
          isBridgeNothingToSendFinal,
          composeFailedBridgeFallbackContent,
          bridgePostText,
          attributableBridgeReplyMarkers,
          bridgeTurnOutcome: () => 'completed',
          usageLimitTracker: { noteTurnCompleted: vi.fn() },
          notifyExplicitRepliesObserved: vi.fn(),
          attributableExplicitReplyMarkersForTurnWindow: () => [],
          traexModelAccessSwitchNotice: undefined,
          send: (msg: any) => { terminalIpc.push(msg); },
          emitTurnTerminal,
          retireStructuredTurnAttribution: vi.fn(),
          releaseInputDeliveryQuarantineForStructuredTerminal: vi.fn(),
          retireRpcLifecycleFromStructuredTerminal: vi.fn(),
          log: vi.fn(),
          t: (key: string) => key,
          cliName: () => 'Pi',
          cliSpawnGeneration: 1,
          modelRemovalReceipts: new Map(),
          modelRemovalReceiptKey,
          isModelRemovalAbort,
          frozenImReplyTurn: () => false,
        };
        emitScope.emptyCompletedBridgeFallbackContent = loadWorkerFunction<() => string>(
          'emptyCompletedBridgeFallbackContent',
          emitScope,
        );
        emitScope.failedBridgeFailureText = loadWorkerFunction<(code?: string, summary?: string) => string>(
          'failedBridgeFailureText',
          emitScope,
        );
        const emitReadyCodexTurns = loadWorkerFunction<() => void>('emitReadyCodexTurns', emitScope);
        emitReadyCodexTurns();

        expect(terminalIpc.some(m => m.type === 'final_output')).toBe(false);
        const termMsg = terminalIpc.find(m => m.type === 'turn_terminal');
        expect(termMsg).toMatchObject({
          type: 'turn_terminal',
          turnId,
          status: 'completed',
          outputDisposition: 'nothing_to_send',
          nativeTurnId: 'pi_entry_open_01',
        });

        await persistTurnTerminal({
          dataDir,
          botAppId: 'app_pi',
          session: { sessionId },
          terminal: {
            turnId: termMsg.turnId,
            dispatchAttempt: termMsg.dispatchAttempt,
            status: termMsg.status,
            completedAtMs: 1_700_000_005_000,
            durationMs: 4200,
            nativeTurnId: termMsg.nativeTurnId,
          },
          store,
        });
      } finally {
        store.close();
      }

      // 6. Real feedback.revised hook event carries execution.nativeTurnId + execution metadata.
      const hookEvent = await runFeedbackRevisedHookCheck(dataDir, 'app_pi', 'om_pi_direct_send');
      expect(hookEvent.type).toBe('feedback.revised');
      expect(hookEvent.execution).toMatchObject({
        nativeSessionId,
        nativeTurnId: 'pi_entry_open_01',
        cliId: 'pi',
        durationMs: 4200,
        status: 'completed',
      });
      expect(hookEvent.execution?.completedAt).toBeTruthy();
    } finally {
      if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prevDataDir;
    }
  });

  it('Ordinary Codex (without internalParentWaitEnabled) mid-turn botmux send -> BOTMUX_NOTHING_TO_SEND wires nativeTurnId end-to-end without manual seeding', async () => {
    const dataDir = tempDir('botmux-codex-midturn-');
    const prevDataDir = process.env.SESSION_DATA_DIR;
    process.env.SESSION_DATA_DIR = dataDir;
    const sessionId = '33333333-3333-4333-8333-333333333333';
    const nativeSessionId = '44444444-4444-4444-8444-444444444444';
    const turnId = 'om_codex_turn_1';
    const rolloutFile = join(dataDir, `rollout-2026-12-24-${nativeSessionId}.jsonl`);

    try {
      stageSessionTurnInbound(dataDir, sessionId, turnId, {
        via: 'lark',
        messageId: turnId,
        text: 'Inspect the build failure',
        placement: { kind: 'topic', rootMessageId: 'om_root_codex' },
      });
      recordSessionTurnInput({
        dataDir,
        sessionId,
        turnId,
        input: 'Inspect the build failure',
        cliId: 'codex',
        cliSessionId: nativeSessionId,
      });
      expect(readSessionTurnNativeAnchor(dataDir, sessionId, turnId)?.cliEntryId).toBeUndefined();

      const sentIpc: any[] = [];
      const ackSpy = vi.fn();
      const daemonSession: any = {
        larkAppId: 'app_codex',
        chatId: 'oc_chat_codex',
        cliVersion: '0.135.0',
        managedTurnOrigin: { turnId },
        session: {
          sessionId,
          status: 'active',
          cliId: 'codex',
          cliSessionId: nativeSessionId,
          rootMessageId: 'om_root_codex',
          model: 'gpt-5',
        },
      };
      const queue = new CodexBridgeQueue(() => 1_700_000_000_500);
      const workerScope: Record<string, any> = {
        startupNativeInputSeen: false,
        sessionId,
        cliSpawnGeneration: 1,
        currentBotmuxTurnId: turnId,
        currentBotmuxDispatchAttempt: undefined,
        // Ordinary Codex: internalParentWaitEnabled is explicitly NOT enabled.
        lastInitConfig: { cliId: 'codex', adoptMode: false },
        codexRpcEngine: undefined,
        inputDeliveryObservedCliSessionId: nativeSessionId,
        codexBridgeRolloutPath: rolloutFile,
        codexBridgeQueue: queue,
        nativeSessionForkPending: () => false,
        turnTerminalEmitted: () => false,
        inflightInputs: { onTurnStarted: vi.fn() },
        queuedActivationReceipts: {},
        isAuthoritativeStructuredTranscriptTurn,
        inputDeliveryEvidence: { observeAuthoritativeReceipt: vi.fn() },
        acknowledgeNativeInputConsumed: ackSpy,
        publishObservedTurnNativeAnchor,
        updateSessionTurnNativeAnchor,
        send: (frame: any) => {
          sentIpc.push(frame);
          if (frame?.type === 'turn_native_anchor') {
            rememberTurnNativeTurnId(daemonSession, frame.turnId, frame.dispatchAttempt, frame.nativeTurnId);
            rememberTurnNativeSessionId(daemonSession, frame.turnId, frame.dispatchAttempt, frame.nativeSessionId);
          }
        },
        log: vi.fn(),
      };
      const observe = loadWorkerFunction<(turn: any, evidence: any) => void>('observeAuthoritativeStructuredTurnStart', workerScope);
      queue.setTurnStartObserver(observe);
      queue.mark(turnId, 'Inspect the build failure', 1_700_000_000_000);

      // Mid-turn Codex rollout: session_meta + task_started + user message (no task_complete yet).
      const lines = [
        JSON.stringify({ timestamp: '2026-12-24T01:00:00.000Z', type: 'session_meta', payload: { id: nativeSessionId } }),
        JSON.stringify({ timestamp: '2026-12-24T01:00:01.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'codex_native_turn_77' } }),
        JSON.stringify({
          timestamp: '2026-12-24T01:00:01.100Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Inspect the build failure' }],
          },
        }),
      ];
      writeFileSync(rolloutFile, `${lines.join('\n')}\n`, 'utf8');

      const midDrain = drainCodexRollout(rolloutFile, 0);
      queue.ingest(midDrain.events);

      // State-machine safety: ordinary Codex must NOT invoke acknowledgeNativeInputConsumed.
      expect(ackSpy).not.toHaveBeenCalled();
      expect(sentIpc).toContainEqual({
        type: 'turn_native_anchor',
        turnId,
        nativeTurnId: 'codex_native_turn_77',
        nativeSessionId,
      });
      expect(readSessionTurnNativeAnchor(dataDir, sessionId, turnId)?.cliEntryId).toBe('codex_native_turn_77');
      expect(lookupTurnNativeTurnId(daemonSession, turnId)).toBe('codex_native_turn_77');
      expect(lookupTurnNativeSessionId(daemonSession, turnId)).toBe(nativeSessionId);

      const store = await SkillFeedbackStore.open(dataDir);
      try {
        const relayed = await recordRelayedTurnDelivery({
          ds: daemonSession,
          body: { messageId: 'om_codex_relayed_send', content: 'Root cause identified.', expectedTurnId: turnId },
          store,
        });
        expect(relayed).toMatchObject({ ok: true, duplicate: false });
        expect(store.findDeliveryByPlatformMessage('lark', 'app_codex', 'om_codex_relayed_send')?.nativeTurnId)
          .toBe('codex_native_turn_77');

        // Turn completes silently with BOTMUX_NOTHING_TO_SEND.
        writeFileSync(
          rolloutFile,
          `${[...lines, JSON.stringify({
            timestamp: '2026-12-24T01:00:04.000Z',
            type: 'event_msg',
            payload: { type: 'task_complete', turn_id: 'codex_native_turn_77', last_agent_message: BRIDGE_NOTHING_TO_SEND_SENTINEL },
          })].join('\n')}\n`,
          'utf8',
        );
        const endDrain = drainCodexRollout(rolloutFile, midDrain.newOffset);
        queue.ingest(endDrain.events);

        // Drive REAL emitReadyCodexTurns -> REAL emitTurnTerminal for ordinary Codex too!
        const codexTerminalIpc: any[] = [];
        const { emitTurnTerminal: emitCodexTurnTerminal } = buildEmitTurnTerminalHarness(sessionId, codexTerminalIpc);
        const codexEmitScope: Record<string, any> = {
          codexBridgeQueue: queue,
          workerSessionEventScope: undefined,
          recoverTraexQuotaTurn: () => false,
          universalOutputHandoff: undefined,
          checkpointCodexAdoptRecovery: vi.fn(),
          checkpointStructuredBridgeRecovery: vi.fn(),
          armPostTerminalInputFence: vi.fn(),
          lastInitConfig: { cliId: 'codex', adoptMode: false, chatId: 'oc_chat_codex', rootMessageId: 'om_root_codex' },
          sessionId,
          isExistingAppServerSharedBridge: () => false,
          structuredBridgeIs: (id: string) => id === 'codex',
          zeroPromptTerminalSync: () => false,
          replyDeliveryMode: () => 'send',
          deliveredFinalFailureNoticeSuppressed: () => false,
          readSendMarkers: () => [],
          bridgeGateInputForTurn,
          structuredFallbackKind,
          shouldSuppressStructuredFallback,
          isBridgeNothingToSendFinal,
          composeFailedBridgeFallbackContent,
          bridgePostText,
          attributableBridgeReplyMarkers,
          bridgeTurnOutcome: () => 'completed',
          usageLimitTracker: { noteTurnCompleted: vi.fn() },
          notifyExplicitRepliesObserved: vi.fn(),
          attributableExplicitReplyMarkersForTurnWindow: () => [],
          traexModelAccessSwitchNotice: undefined,
          send: (msg: any) => { codexTerminalIpc.push(msg); },
          emitTurnTerminal: emitCodexTurnTerminal,
          retireStructuredTurnAttribution: vi.fn(),
          releaseInputDeliveryQuarantineForStructuredTerminal: vi.fn(),
          retireRpcLifecycleFromStructuredTerminal: vi.fn(),
          log: vi.fn(),
          t: (key: string) => key,
          cliName: () => 'Codex',
          cliSpawnGeneration: 1,
          modelRemovalReceipts: new Map(),
          modelRemovalReceiptKey,
          isModelRemovalAbort,
          frozenImReplyTurn: () => false,
        };
        codexEmitScope.emptyCompletedBridgeFallbackContent = loadWorkerFunction<() => string>(
          'emptyCompletedBridgeFallbackContent',
          codexEmitScope,
        );
        codexEmitScope.failedBridgeFailureText = loadWorkerFunction<(code?: string, summary?: string) => string>(
          'failedBridgeFailureText',
          codexEmitScope,
        );
        const emitReadyCodexTurns = loadWorkerFunction<() => void>('emitReadyCodexTurns', codexEmitScope);
        emitReadyCodexTurns();

        expect(codexTerminalIpc.some(m => m.type === 'final_output')).toBe(false);
        const codexTerm = codexTerminalIpc.find(m => m.type === 'turn_terminal');
        expect(codexTerm).toMatchObject({
          type: 'turn_terminal',
          turnId,
          status: 'completed',
          outputDisposition: 'nothing_to_send',
          nativeTurnId: 'codex_native_turn_77',
        });

        await persistTurnTerminal({
          dataDir,
          botAppId: 'app_codex',
          session: { sessionId },
          terminal: {
            turnId: codexTerm.turnId,
            status: codexTerm.status,
            completedAtMs: 1_700_000_004_000,
            durationMs: 3100,
            nativeTurnId: codexTerm.nativeTurnId,
          },
          store,
        });
      } finally {
        store.close();
      }

      const hookEvent = await runFeedbackRevisedHookCheck(dataDir, 'app_codex', 'om_codex_relayed_send');
      expect(hookEvent.execution).toMatchObject({
        nativeSessionId,
        nativeTurnId: 'codex_native_turn_77',
        cliId: 'codex',
        durationMs: 3100,
        status: 'completed',
      });
    } finally {
      if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prevDataDir;
    }
  });
});

describe('Turn-terminal native_turn_id backfill across SQLite, PostgreSQL, and Supabase', () => {
  it('backfills NULL deliveries on turn terminal, preserves existing non-null values, ignores blank values, and handles out-of-order and repeat terminals in SQLite', async () => {
    const dataDir = tempDir('botmux-sqlite-backfill-');
    const store = await SkillFeedbackStore.open(dataDir);
    try {
      // 1. Mid-turn race: delivery recorded with native_turn_id = NULL, terminal arrives later with nativeTurnId.
      const raced = store.recordTurnDelivery({
        botAppId: 'app_a', sessionId: 'sid_race', turnId: 'turn_race',
        nativeSessionId: 'ns_race',
        platform: 'lark', platformAppId: 'app_a', platformMessageId: 'om_race',
        chatId: 'oc_1', topicRootId: 'om_root', dispatchAttempt: 1,
        content: 'fast mid-turn send', cliId: 'pi', cardMode: 'feedback', status: 'delivered',
      });
      expect(raced.nativeTurnId).toBeUndefined();

      const tryRes = store.tryRecordTurnTerminal({
        botAppId: 'app_a', sessionId: 'sid_race', turnId: 'turn_race', dispatchAttempt: 1,
        status: 'completed', completedAt: '2026-12-24T01:05:00.000Z', durationMs: 1850,
        nativeTurnId: '  nt_raced_backfill  ',
      });
      expect(tryRes.done).toBe(true);
      if (tryRes.done) {
        expect(tryRes.payload?.nativeTurnId).toBe('nt_raced_backfill');
      }
      const afterBackfill = store.findDeliveryById(raced.deliveryId);
      expect(afterBackfill?.deliveryId).toBe(raced.deliveryId);
      expect(afterBackfill?.nativeTurnId).toBe('nt_raced_backfill');
      expect(afterBackfill?.status).toBe('completed');
      expect(afterBackfill?.durationMs).toBe(1850);

      // 2. COALESCE preservation: existing non-null native_turn_id must NOT be overwritten.
      const existing = store.recordTurnDelivery({
        botAppId: 'app_a', sessionId: 'sid_keep', turnId: 'turn_keep',
        nativeSessionId: 'ns_keep', nativeTurnId: 'nt_original',
        platform: 'lark', platformAppId: 'app_a', platformMessageId: 'om_keep',
        chatId: 'oc_1', topicRootId: 'om_root', dispatchAttempt: 1,
        content: 'already anchored', cliId: 'codex', cardMode: 'feedback', status: 'delivered',
      });
      const keepPayload = store.recordTurnTerminal({
        botAppId: 'app_a', sessionId: 'sid_keep', turnId: 'turn_keep', dispatchAttempt: 1,
        status: 'completed', nativeTurnId: 'nt_should_not_overwrite',
      });
      expect(keepPayload?.nativeTurnId).toBe('nt_original');
      expect(store.findDeliveryById(existing.deliveryId)?.nativeTurnId).toBe('nt_original');
      store.recordTurnTerminal({
        botAppId: 'app_a', sessionId: 'sid_keep', turnId: 'turn_keep', dispatchAttempt: 1,
        status: 'completed', nativeTurnId: 'nt_repeat_must_not_overwrite',
      });
      const keepCompletion = store.listTurnCompletionEvents().find(event => event.deliveryId === existing.deliveryId);
      expect(keepCompletion?.payload.nativeTurnId).toBe('nt_original');
      expect(store.listFeedbackEvents().find(event => event.eventId === keepCompletion?.eventId)?.data.nativeTurnId).toBe('nt_original');

      // 3. Whitespace-only nativeTurnId is normalized to null and ignored.
      const blank = store.recordTurnDelivery({
        botAppId: 'app_a', sessionId: 'sid_blank', turnId: 'turn_blank',
        platform: 'lark', platformAppId: 'app_a', platformMessageId: 'om_blank',
        chatId: 'oc_1', topicRootId: 'om_root', dispatchAttempt: 1,
        content: 'blank test', cliId: 'pi', cardMode: 'card', status: 'delivered',
      });
      const blankPayload = store.recordTurnTerminal({
        botAppId: 'app_a', sessionId: 'sid_blank', turnId: 'turn_blank', dispatchAttempt: 1,
        status: 'completed', nativeTurnId: '   \t  ',
      });
      expect(blankPayload?.nativeTurnId).toBeUndefined();
      expect(store.findDeliveryById(blank.deliveryId)?.nativeTurnId).toBeUndefined();

      // 4. Out-of-order: recordTurnTerminal arrives BEFORE recordTurnDelivery.
      const earlyResult = store.recordTurnTerminal({
        botAppId: 'app_a', sessionId: 'sid_ooo', turnId: 'turn_ooo', dispatchAttempt: 1,
        status: 'completed', completedAt: '2026-12-24T01:06:00.000Z', durationMs: 900,
        nativeTurnId: 'nt_early_terminal',
      });
      expect(earlyResult).toBeUndefined();
      const lateDelivery = store.recordTurnDelivery({
        botAppId: 'app_a', sessionId: 'sid_ooo', turnId: 'turn_ooo',
        platform: 'lark', platformAppId: 'app_a', platformMessageId: 'om_ooo',
        chatId: 'oc_1', topicRootId: 'om_root', dispatchAttempt: 1,
        content: 'late delivery', cliId: 'pi', cardMode: 'feedback', status: 'delivered',
      });
      expect(lateDelivery.nativeTurnId).toBe('nt_early_terminal');
      expect(lateDelivery.status).toBe('completed');
      const oooEvent = store.listTurnCompletionEvents().find(e => e.deliveryId === lateDelivery.deliveryId);
      expect(oooEvent?.payload.nativeTurnId).toBe('nt_early_terminal');

      // 5. Idempotent repeat terminal: first terminal had no nativeTurnId, second brings it.
      const retryDel = store.recordTurnDelivery({
        botAppId: 'app_a', sessionId: 'sid_repeat', turnId: 'turn_repeat',
        platform: 'lark', platformAppId: 'app_a', platformMessageId: 'om_repeat',
        chatId: 'oc_1', topicRootId: 'om_root', dispatchAttempt: 1,
        content: 'repeat terminal', cliId: 'pi', cardMode: 'feedback', status: 'delivered',
      });
      store.recordTurnTerminal({
        botAppId: 'app_a', sessionId: 'sid_repeat', turnId: 'turn_repeat', dispatchAttempt: 1,
        status: 'completed',
      });
      expect(store.findDeliveryById(retryDel.deliveryId)?.nativeTurnId).toBeUndefined();
      store.recordTurnTerminal({
        botAppId: 'app_a', sessionId: 'sid_repeat', turnId: 'turn_repeat', dispatchAttempt: 1,
        status: 'completed', nativeTurnId: 'nt_repeat_backfill',
      });
      expect(store.findDeliveryById(retryDel.deliveryId)?.nativeTurnId).toBe('nt_repeat_backfill');
      const repeatCompletion = store.listTurnCompletionEvents().find(event => event.deliveryId === retryDel.deliveryId);
      expect(repeatCompletion?.payload.nativeTurnId).toBe('nt_repeat_backfill');
      expect(store.listFeedbackEvents().find(event => event.eventId === repeatCompletion?.eventId)?.data.nativeTurnId).toBe('nt_repeat_backfill');

      // 6. resolveStatus returning undefined and turn_terminal_status_conflict must NOT backfill deliveries.native_turn_id.
      const unresolved = store.recordTurnDelivery({
        botAppId: 'app_a', sessionId: 'sid_unres', turnId: 'turn_unres',
        platform: 'lark', platformAppId: 'app_a', platformMessageId: 'om_unres',
        chatId: 'oc_1', topicRootId: 'om_root', dispatchAttempt: 1,
        content: 'unresolved status', cliId: 'pi', cardMode: 'card', status: 'delivered',
      });
      const unresOutcome = store.tryRecordTurnTerminal({
        botAppId: 'app_a', sessionId: 'sid_unres', turnId: 'turn_unres', dispatchAttempt: 1,
        status: 'completed', nativeTurnId: 'nt_should_not_write',
      }, () => undefined);
      expect(unresOutcome).toEqual({ done: true, payload: undefined });
      expect(store.findDeliveryById(unresolved.deliveryId)?.nativeTurnId).toBeUndefined();

      const conflictDel = store.recordTurnDelivery({
        botAppId: 'app_a', sessionId: 'sid_conf', turnId: 'turn_conf',
        platform: 'lark', platformAppId: 'app_a', platformMessageId: 'om_conf',
        chatId: 'oc_1', topicRootId: 'om_root', dispatchAttempt: 1,
        content: 'conflict test', cliId: 'pi', cardMode: 'card', status: 'delivered',
      });
      store.recordTurnTerminal({
        botAppId: 'app_a', sessionId: 'sid_conf', turnId: 'turn_conf', dispatchAttempt: 1,
        status: 'completed',
      });
      expect(() => store.recordTurnTerminal({
        botAppId: 'app_a', sessionId: 'sid_conf', turnId: 'turn_conf', dispatchAttempt: 1,
        status: 'failed', nativeTurnId: 'nt_conflict_ignored',
      })).toThrow('turn_terminal_status_conflict');
      expect(store.findDeliveryById(conflictDel.deliveryId)?.nativeTurnId).toBeUndefined();

      // 7. Enqueue queue path also forwards nativeTurnId through tryRecordTurnTerminal,
      // including when a second same-key enqueue supplies nativeTurnId while the first
      // undefined-nativeTurnId write is still in flight, and ignores conflicting statuses.
      const queuedDel = store.recordTurnDelivery({
        botAppId: 'app_a', sessionId: 'sid_queue', turnId: 'turn_queue',
        platform: 'lark', platformAppId: 'app_a', platformMessageId: 'om_queue',
        chatId: 'oc_1', topicRootId: 'om_root', dispatchAttempt: 1,
        content: 'queued backfill', cliId: 'pi', cardMode: 'feedback', status: 'delivered',
      });
      const firstTerminalInput = { turnId: 'turn_queue', dispatchAttempt: 1, status: 'completed' as const };
      const p1 = enqueueTurnTerminal({
        dataDir,
        botAppId: 'app_a',
        sessionId: 'sid_queue',
        terminal: firstTerminalInput,
      });
      const conflictErrors: unknown[] = [];
      // Status-conflicting duplicate must surface conflict and NOT mutate the in-flight item.
      const pConflict = enqueueTurnTerminal({
        dataDir,
        botAppId: 'app_a',
        sessionId: 'sid_queue',
        terminal: { turnId: 'turn_queue', dispatchAttempt: 1, status: 'failed', nativeTurnId: 'nt_wrong_status' },
        onError: err => conflictErrors.push(err),
      });
      // Same-status duplicate supplying nativeTurnId triggers follow-up backfill without mutating caller's input.
      const p2 = enqueueTurnTerminal({
        dataDir,
        botAppId: 'app_a',
        sessionId: 'sid_queue',
        terminal: { turnId: 'turn_queue', dispatchAttempt: 1, status: 'completed', nativeTurnId: 'nt_via_queue' },
      });
      await Promise.all([p1, pConflict, p2]);
      expect(await drainTurnTerminalQueue(5000)).toBe(0);
      expect(conflictErrors).toHaveLength(1);
      expect(firstTerminalInput).not.toHaveProperty('nativeTurnId');
      expect(store.findDeliveryById(queuedDel.deliveryId)?.nativeTurnId).toBe('nt_via_queue');
    } finally {
      store.close();
    }

    // Backfilled delivery surfaces execution.nativeTurnId on feedback.revised hook event.
    const hookEvent = await runFeedbackRevisedHookCheck(dataDir, 'app_a', 'om_race');
    expect(hookEvent.execution).toMatchObject({
      nativeSessionId: 'ns_race',
      nativeTurnId: 'nt_raced_backfill',
      cliId: 'pi',
      durationMs: 1850,
      status: 'completed',
    });
  });

  it('re-runs the terminal write once when nativeTurnId merges while the first id-less write is in flight', async () => {
    __testOnly_reopenTurnTerminalAdmission();
    const dataDir = tempDir('botmux-queue-inflight-');
    const calls: any[] = [];
    let releaseFirstWrite: () => void = () => {};
    const firstWriteEntered = new Promise<void>(resolve => { releaseFirstWrite = resolve; });
    let firstWrite = true;
    // An async remote store (Postgres/Supabase) keeps the first write in flight
    // across an await, so a same-key duplicate can merge nativeTurnId after the
    // first call already captured its (undefined) id.
    const fakeStore: any = {
      async tryRecordTurnTerminal(input: any) {
        calls.push(input);
        if (firstWrite && input.nativeTurnId === undefined) {
          firstWrite = false;
          await firstWriteEntered;
        }
        return { done: true, payload: undefined };
      },
    };

    const p1 = enqueueTurnTerminal({
      dataDir,
      botAppId: 'app_inflight',
      sessionId: 'sid_inflight',
      terminal: { turnId: 'turn_inflight', dispatchAttempt: 0, status: 'completed' },
      store: fakeStore,
    });
    await vi.waitFor(() => expect(calls).toHaveLength(1));

    // Duplicate arrives while the first (id-less) write is still pending.
    const p2 = enqueueTurnTerminal({
      dataDir,
      botAppId: 'app_inflight',
      sessionId: 'sid_inflight',
      terminal: { turnId: 'turn_inflight', dispatchAttempt: 0, status: 'completed', nativeTurnId: 'nt_late' },
      store: fakeStore,
    });

    // Let the first write settle; the queue must perform one follow-up write
    // carrying the merged id before resolving the shared promise.
    releaseFirstWrite();
    await Promise.all([p1, p2]);
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[0].nativeTurnId).toBeUndefined();
    expect(calls[1].nativeTurnId).toBe('nt_late');
    expect(await drainTurnTerminalQueue(5000)).toBe(0);
  });

  it('corrects the existing completion and pending outbox after a real in-flight nativeTurnId merge', async () => {
    __testOnly_reopenTurnTerminalAdmission();
    const dataDir = tempDir('botmux-queue-inflight-event-');
    const store = await SkillFeedbackStore.open(dataDir);
    try {
      const delivery = store.recordTurnDelivery({
        botAppId: 'app_inflight_event', sessionId: 'sid_inflight_event', turnId: 'turn_inflight_event',
        platform: 'lark', platformAppId: 'app_inflight_event', platformMessageId: 'om_inflight_event',
        content: 'in-flight event correction', cliId: 'pi', cardMode: 'feedback', status: 'delivered',
        webhookDestinations: [{ id: 'dst-inflight', enabled: true, url: 'https://example.test/hook', eventTypes: ['turn.completed'], secretRef: 'env:TEST', timeoutMs: 1000 }],
      });
      let releaseFirstWrite!: () => void;
      const firstMayFinish = new Promise<void>(resolve => { releaseFirstWrite = resolve; });
      let markFirstEntered!: () => void;
      const firstEntered = new Promise<void>(resolve => { markFirstEntered = resolve; });
      const calls: any[] = [];
      let firstCompletion: any;
      let firstFeedbackEvent: any;
      let firstOutbox: any;
      let firstStreamSequence = 0;
      const delayedStore: any = {
        async tryRecordTurnTerminal(input: any) {
          calls.push(input);
          const first = calls.length === 1;
          if (first) {
            markFirstEntered();
            await firstMayFinish;
          }
          const result = store.tryRecordTurnTerminal(input);
          if (first) {
            firstCompletion = store.listTurnCompletionEvents()[0];
            firstFeedbackEvent = store.listFeedbackEvents()[0];
            firstOutbox = store.listFeedbackOutbox()[0];
            firstStreamSequence = store.readFeedbackEventsAfter({ after: 0, limit: 1 })[0].sequence;
          }
          return result;
        },
      };
      const p1 = enqueueTurnTerminal({
        dataDir, botAppId: 'app_inflight_event', sessionId: 'sid_inflight_event',
        terminal: { turnId: 'turn_inflight_event', dispatchAttempt: 0, status: 'completed' },
        store: delayedStore,
      });
      await firstEntered;
      const p2 = enqueueTurnTerminal({
        dataDir, botAppId: 'app_inflight_event', sessionId: 'sid_inflight_event',
        terminal: { turnId: 'turn_inflight_event', dispatchAttempt: 0, status: 'completed', nativeTurnId: 'nt_inflight_late' },
        store: delayedStore,
      });
      releaseFirstWrite();
      await Promise.all([p1, p2]);
      expect(await drainTurnTerminalQueue(5000)).toBe(0);

      expect(calls).toHaveLength(2);
      expect(firstCompletion.payload.nativeTurnId).toBeUndefined();
      expect(firstFeedbackEvent.data.nativeTurnId).toBeUndefined();
      expect(firstOutbox.event.data.nativeTurnId).toBeUndefined();
      const corrected = store.listTurnCompletionEvents();
      expect(corrected).toHaveLength(1);
      expect(corrected[0]).toMatchObject({ eventId: firstCompletion.eventId, deliveryId: delivery.deliveryId });
      expect(corrected[0].payload.nativeTurnId).toBe('nt_inflight_late');
      const feedbackEvents = store.listFeedbackEvents();
      expect(feedbackEvents).toHaveLength(1);
      expect(feedbackEvents[0].eventId).toBe(firstFeedbackEvent.eventId);
      expect(feedbackEvents[0].data.nativeTurnId).toBe('nt_inflight_late');
      const replay = store.readFeedbackEventsAfter({ after: 0, limit: 10 });
      expect(replay).toHaveLength(1);
      expect(replay[0].sequence).toBeGreaterThan(firstStreamSequence);
      expect(replay[0]).toMatchObject({ event: { eventId: firstFeedbackEvent.eventId, data: { nativeTurnId: 'nt_inflight_late' } } });
      expect(store.readFeedbackEventsAfter({ after: firstStreamSequence, limit: 10 })).toMatchObject([
        { sequence: replay[0].sequence, event: { eventId: firstFeedbackEvent.eventId, data: { nativeTurnId: 'nt_inflight_late' } } },
      ]);
      const pending = store.listFeedbackOutbox();
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatchObject({ outboxId: firstOutbox.outboxId, status: 'pending', attempts: 0 });
      expect(pending[0].event.data.nativeTurnId).toBe('nt_inflight_late');
      const claimed = store.claimFeedbackOutbox({ now: Date.now() + 1000, limit: 1, claimToken: 'claim-corrected' });
      expect(claimed).toHaveLength(1);
      expect(claimed[0].outboxId).toBe(firstOutbox.outboxId);
      expect(claimed[0].event.data.nativeTurnId).toBe('nt_inflight_late');
    } finally {
      store.close();
    }
  });

  it('corrects stored events after delivery without requeuing outbox or overwriting a later ID', async () => {
    const dataDir = tempDir('botmux-delivered-event-correction-');
    const store = await SkillFeedbackStore.open(dataDir);
    try {
      store.recordTurnDelivery({
        botAppId: 'app_delivered_event', sessionId: 'sid_delivered_event', turnId: 'turn_delivered_event',
        platform: 'lark', platformAppId: 'app_delivered_event', platformMessageId: 'om_delivered_event',
        content: 'delivered event correction', cliId: 'pi', cardMode: 'feedback', status: 'delivered',
        webhookDestinations: [{ id: 'dst-delivered', enabled: true, url: 'https://example.test/hook', eventTypes: ['turn.completed'], secretRef: 'env:TEST', timeoutMs: 1000 }],
      });
      store.recordTurnTerminal({ botAppId: 'app_delivered_event', sessionId: 'sid_delivered_event', turnId: 'turn_delivered_event', status: 'completed' });
      const initialCursor = store.readFeedbackEventsAfter({ after: 0, limit: 1 })[0].sequence;
      const [claimed] = store.claimFeedbackOutbox({ now: Date.now() + 1000, limit: 1, claimToken: 'claim-before-correction' });
      expect(claimed.event.data.nativeTurnId).toBeUndefined();
      expect(store.settleFeedbackOutboxDelivered(claimed.outboxId, 'claim-before-correction', 200, new Date().toISOString())).toBe(true);

      const corrected = store.recordTurnTerminal({
        botAppId: 'app_delivered_event', sessionId: 'sid_delivered_event', turnId: 'turn_delivered_event',
        status: 'completed', nativeTurnId: 'nt_after_delivered',
      });
      expect(corrected?.nativeTurnId).toBe('nt_after_delivered');
      const outbox = store.listFeedbackOutbox();
      expect(outbox).toHaveLength(1);
      expect(outbox[0]).toMatchObject({ outboxId: claimed.outboxId, status: 'delivered', attempts: 1 });
      expect(outbox[0].event.data.nativeTurnId).toBe('nt_after_delivered');
      expect(store.claimFeedbackOutbox({ now: Date.now() + 2000, limit: 10, claimToken: 'must-not-redeliver' })).toEqual([]);
      const revision = store.readFeedbackEventsAfter({ after: initialCursor, limit: 10 });
      expect(revision).toHaveLength(1);
      expect(revision[0].sequence).toBeGreaterThan(initialCursor);
      expect(revision[0]).toMatchObject({ event: { eventId: claimed.event.eventId, data: { nativeTurnId: 'nt_after_delivered' } } });
      const revisionCursor = revision[0].sequence;

      store.recordTurnTerminal({
        botAppId: 'app_delivered_event', sessionId: 'sid_delivered_event', turnId: 'turn_delivered_event',
        status: 'completed', nativeTurnId: 'nt_must_not_replace',
      });
      expect(store.listTurnCompletionEvents()).toHaveLength(1);
      expect(store.listTurnCompletionEvents()[0].payload.nativeTurnId).toBe('nt_after_delivered');
      expect(store.listFeedbackOutbox()).toHaveLength(1);
      expect(store.listFeedbackOutbox()[0].event.data.nativeTurnId).toBe('nt_after_delivered');
      expect(store.readFeedbackEventsAfter({ after: revisionCursor, limit: 10 })).toEqual([]);
    } finally {
      store.close();
    }
  });

  it('migrates v9 SQLite idempotently to v10 and preserves turn_terminals.native_turn_id through maintenance snapshot', async () => {
    const dataDir = tempDir('botmux-sqlite-v9-to-v10-');
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(join(dataDir, 'botmux-feedback.sqlite'));
    db.exec(`
      PRAGMA foreign_keys=ON;
      CREATE TABLE interactions(interaction_id TEXT PRIMARY KEY, context_json TEXT, created_at TEXT NOT NULL);
      CREATE TABLE skill_runs(skill_run_id TEXT PRIMARY KEY, interaction_id TEXT NOT NULL REFERENCES interactions(interaction_id), skill_ref TEXT NOT NULL, context_json TEXT, created_at TEXT NOT NULL);
      CREATE TABLE responses(response_id TEXT PRIMARY KEY, interaction_id TEXT NOT NULL REFERENCES interactions(interaction_id), skill_run_id TEXT REFERENCES skill_runs(skill_run_id), content_hash TEXT NOT NULL, content_ref TEXT, created_at TEXT NOT NULL);
      CREATE UNIQUE INDEX responses_identity ON responses(interaction_id, content_hash);
      CREATE TABLE deliveries(
        delivery_id TEXT PRIMARY KEY, response_id TEXT NOT NULL REFERENCES responses(response_id),
        platform TEXT NOT NULL, platform_message_id TEXT NOT NULL, platform_app_id TEXT NOT NULL,
        level TEXT NOT NULL DEFAULT 'L1' CHECK(level IN ('L0','L1','L2')),
        policy_snapshot_json TEXT, base_card_json TEXT, requester_subject_id TEXT, context_json TEXT, created_at TEXT NOT NULL,
        bot_app_id TEXT, session_id TEXT, turn_id TEXT, native_session_id TEXT, native_turn_id TEXT, dispatch_attempt INTEGER,
        chat_id TEXT, topic_root_id TEXT, scope TEXT, workflow_id TEXT, task_id TEXT, parent_task_id TEXT,
        cli_id TEXT, cli_version TEXT, model TEXT, reasoning_effort TEXT, skill_name TEXT, skill_version TEXT,
        card_mode TEXT, status TEXT, duration_ms INTEGER, usage_json TEXT, completed_at TEXT,
        webhook_destinations_json TEXT, correlation_discriminator TEXT NOT NULL DEFAULT '',
        UNIQUE(platform,platform_app_id,platform_message_id)
      );
      CREATE UNIQUE INDEX deliveries_correlation_identity
        ON deliveries(bot_app_id, session_id, turn_id, IFNULL(native_session_id,''), IFNULL(dispatch_attempt,0), correlation_discriminator, response_id)
        WHERE bot_app_id IS NOT NULL AND session_id IS NOT NULL AND turn_id IS NOT NULL;
      CREATE TABLE feedback_revisions(
        feedback_id TEXT PRIMARY KEY, delivery_id TEXT NOT NULL REFERENCES deliveries(delivery_id),
        operator_subject_id TEXT NOT NULL, revision INTEGER NOT NULL, result TEXT NOT NULL, semantic TEXT,
        reason_key TEXT, comment_text TEXT, callback_key TEXT NOT NULL UNIQUE,
        supersedes_feedback_id TEXT REFERENCES feedback_revisions(feedback_id), created_at TEXT NOT NULL,
        UNIQUE(delivery_id,operator_subject_id,revision)
      );
      CREATE TABLE turn_terminals(
        bot_app_id TEXT NOT NULL, session_id TEXT NOT NULL, turn_id TEXT NOT NULL,
        dispatch_attempt INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL CHECK(status IN ('completed','failed','cancelled','ambiguous')),
        completed_at TEXT NOT NULL, duration_ms INTEGER, usage_json TEXT,
        completed_at_estimated INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY(bot_app_id,session_id,turn_id,dispatch_attempt)
      );
      CREATE TABLE turn_completion_events(
        event_id TEXT PRIMARY KEY, delivery_id TEXT NOT NULL UNIQUE REFERENCES deliveries(delivery_id),
        event_type TEXT NOT NULL CHECK(event_type='turn.completed'), version INTEGER NOT NULL CHECK(version=1),
        payload_json TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE feedback_events(
        event_id TEXT PRIMARY KEY, event_type TEXT NOT NULL CHECK(event_type IN ('turn.completed','feedback.revised')),
        version INTEGER NOT NULL CHECK(version=1), aggregate_id TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE feedback_outbox(
        outbox_id TEXT PRIMARY KEY, event_id TEXT NOT NULL REFERENCES feedback_events(event_id),
        destination_id TEXT NOT NULL, destination_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending','inflight','delivered','failed')),
        attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL, claimed_at INTEGER, claim_token TEXT,
        last_http_status INTEGER, last_error TEXT, delivered_at TEXT, created_at TEXT NOT NULL,
        UNIQUE(event_id,destination_id)
      );
      INSERT INTO turn_terminals VALUES('app_v9','sid_v9','turn_v9',0,'completed','2026-10-01T00:00:00.000Z',500,NULL,0);
      PRAGMA user_version=9;
    `);
    db.close();

    const [storeA, storeB] = await Promise.all([SkillFeedbackStore.open(dataDir), SkillFeedbackStore.open(dataDir)]);
    storeB.close();
    try {
      expect(storeA.schemaVersion()).toBe(10);
      storeA.recordTurnTerminal({
        botAppId: 'app_v9', sessionId: 'sid_v10', turnId: 'turn_v10', dispatchAttempt: 1,
        status: 'completed', nativeTurnId: 'nt_v10_terminal',
      });
      expect(storeA.integrityCheck()).toEqual({ integrity: 'ok', foreignKeys: [] });
    } finally {
      storeA.close();
    }

    await beginFeedbackMaintenance(dataDir, 'mig-v10-check');
    await freezeFeedbackSource(dataDir, 'mig-v10-check');
    const snap = await createFeedbackSnapshot(dataDir, 'mig-v10-check');
    const working = await workingFeedbackSnapshot(snap.snapshotPath);
    try {
      const terminals = feedbackRows(working, 'turn_terminals');
      expect(terminals.find(r => r.turn_id === 'turn_v9')?.native_turn_id).toBeNull();
      expect(terminals.find(r => r.turn_id === 'turn_v10')?.native_turn_id).toBe('nt_v10_terminal');
    } finally {
      working.close();
    }
  });

  it('aligns PostgreSQL schema/backfill and Supabase DDL for turn_terminals.native_turn_id and COALESCE backfill', async () => {
    // 1. Postgres migration adds turn_terminals.native_turn_id when missing and skips ALTER when present.
    const missingQueries: string[] = [];
    const clientMissing = {
      query: vi.fn(async (sql: string) => {
        missingQueries.push(sql);
        if (sql.includes('FROM pg_namespace')) return { rowCount: 1, rows: [{}] };
        if (sql.includes('to_regclass')) return { rowCount: 1, rows: [{ name: 'feedback_pg.feedback_storage_meta' }] };
        if (sql.includes('FROM feedback_storage_meta')) {
          return { rowCount: 1, rows: [{ version: 1, instance_id: 'inst-pg', state: 'active', migration_id: null }] };
        }
        if (sql.includes("table_name='deliveries'")) return { rowCount: 1, rows: [{}] };
        if (sql.includes("table_name='turn_terminals'")) return { rowCount: 0, rows: [] };
        return { rowCount: 0, rows: [] };
      }),
    } as any;
    await ensurePostgresFeedbackSchema(clientMissing, 'feedback_pg', 'inst-pg');
    expect(missingQueries.some(sql => /ALTER TABLE "feedback_pg"\.turn_terminals ADD COLUMN IF NOT EXISTS native_turn_id TEXT/i.test(sql))).toBe(true);
    expect(missingQueries.some(sql => /ALTER TABLE "feedback_pg"\.deliveries ADD COLUMN/i.test(sql))).toBe(false);

    // 2. Behavioral round-trip through PostgresFeedbackStore: backfill, COALESCE preserve, blank ignored, out-of-order, repeat terminal.
    const tables = {
      responses: new Map<string, Record<string, any>>(),
      deliveries: new Map<string, Record<string, any>>(),
      turn_terminals: new Map<string, Record<string, any>>(),
      turn_completion_events: new Map<string, Record<string, any>>(),
    };
    const executedPgSql: string[] = [];
    const mockClient = {
      release: vi.fn(),
      query: vi.fn(async (sql: string, params: any[] = []) => {
        const norm = sql.replace(/\s+/g, ' ').trim();
        executedPgSql.push(norm);
        if (/^(BEGIN|COMMIT|ROLLBACK)$/i.test(norm) || /pg_advisory_xact_lock/i.test(norm)) return { rowCount: 0, rows: [] };
        if (/FROM\s+pg_namespace\b/i.test(norm)) return { rowCount: 1, rows: [{}] };
        if (/to_regclass/i.test(norm)) return { rowCount: 1, rows: [{ name: 'feedback_pg.feedback_storage_meta' }] };
        if (/information_schema\.columns/i.test(norm)) return { rowCount: 1, rows: [{}] };
        if (/^SELECT\b.*\bFROM\s+feedback_storage_meta\b/i.test(norm)) {
          return { rowCount: 1, rows: [{ version: 1, instance_id: 'inst-pg', state: 'active', migration_id: null }] };
        }
        const insertMatch = norm.match(/^INSERT INTO (\w+)\s*\(([^)]+)\)/i);
        if (insertMatch) {
          const [, table, colsRaw] = insertMatch;
          const cols = colsRaw.split(',').map(c => c.trim());
          const rec = Object.fromEntries(cols.map((c, i) => [c, params[i]]));
          if (table === 'responses' && !tables.responses.has(rec.response_id)) tables.responses.set(rec.response_id, rec);
          if (table === 'deliveries' && !tables.deliveries.has(rec.delivery_id)) tables.deliveries.set(rec.delivery_id, rec);
          if (table === 'turn_terminals') {
            const key = `${rec.bot_app_id}|${rec.session_id}|${rec.turn_id}|${rec.dispatch_attempt}`;
            if (!tables.turn_terminals.has(key)) tables.turn_terminals.set(key, rec);
          }
          if (table === 'turn_completion_events' && !tables.turn_completion_events.has(rec.delivery_id)) {
            tables.turn_completion_events.set(rec.delivery_id, rec);
          }
          return { rowCount: 1, rows: [] };
        }
        if (/^UPDATE\s+turn_completion_events\s+SET\s+payload_json=/i.test(norm)) {
          const row = tables.turn_completion_events.get(params[0]);
          if (row) row.payload_json = params[1];
          return { rowCount: row ? 1 : 0, rows: [] };
        }
        if (/^UPDATE\s+turn_terminals\s+SET\s+native_turn_id=/i.test(norm)) {
          const key = `${params[0]}|${params[1]}|${params[2]}|${params[3]}`;
          const row = tables.turn_terminals.get(key);
          if (row && row.native_turn_id == null) row.native_turn_id = params[4];
          return { rowCount: row ? 1 : 0, rows: [] };
        }
        if (/^UPDATE\s+deliveries\s+SET\s+native_turn_id=/i.test(norm)) {
          let count = 0;
          for (const d of tables.deliveries.values()) {
            if (d.bot_app_id === params[0] && d.session_id === params[1] && d.turn_id === params[2]
              && (d.dispatch_attempt ?? 0) === params[3] && d.native_turn_id == null) {
              d.native_turn_id = params[4];
              count++;
            }
          }
          return { rowCount: count, rows: [] };
        }
        if (/^UPDATE\s+deliveries\s+SET\s+status=/i.test(norm)) {
          const d = tables.deliveries.get(params[5]);
          if (d) {
            d.status = params[0];
            d.duration_ms = params[1] ?? d.duration_ms;
            d.usage_json = params[2] ?? d.usage_json;
            d.completed_at = params[3];
            d.native_turn_id = d.native_turn_id ?? params[4] ?? null;
          }
          return { rowCount: d ? 1 : 0, rows: [] };
        }
        if (/^SELECT\b.*\bFROM\s+responses\b.*\bWHERE\s+response_id\s*=/i.test(norm)) {
          const row = tables.responses.get(params[0]);
          return { rowCount: row ? 1 : 0, rows: row ? [row] : [] };
        }
        if (/^SELECT\b.*\bFROM\s+deliveries\s+d\s+JOIN\s+responses\s+r\b/i.test(norm)) {
          const d = tables.deliveries.get(params[0]);
          const r = d ? tables.responses.get(d.response_id) : undefined;
          const t = d ? tables.turn_terminals.get(`${d.bot_app_id}|${d.session_id}|${d.turn_id}|${d.dispatch_attempt ?? 0}`) : undefined;
          if (!d || !r || !t) return { rowCount: 0, rows: [] };
          return {
            rowCount: 1,
            rows: [{
              ...d, content_hash: r.content_hash, content_ref: r.content_ref,
              terminal_status: t.status, terminal_completed_at: t.completed_at,
              completed_at_estimated: t.completed_at_estimated,
              terminal_duration_ms: t.duration_ms, terminal_usage_json: t.usage_json,
              terminal_native_turn_id: t.native_turn_id ?? null,
            }],
          };
        }
        if (/^SELECT\b.*\bFROM\s+deliveries\b.*\bWHERE\s+delivery_id\s*=/i.test(norm)) {
          const row = tables.deliveries.get(params[0]);
          return { rowCount: row ? 1 : 0, rows: row ? [{ ...row }] : [] };
        }
        if (/^SELECT\s+delivery_id\s+FROM\s+deliveries\b/i.test(norm)) {
          const rows = [...tables.deliveries.values()]
            .filter(d => d.bot_app_id === params[0] && d.session_id === params[1] && d.turn_id === params[2] && (d.dispatch_attempt ?? 0) === params[3])
            .map(d => ({ delivery_id: d.delivery_id }));
          return { rowCount: rows.length, rows };
        }
        if (/^SELECT\b.*\bFROM\s+turn_completion_events\b/i.test(norm)) {
          const row = tables.turn_completion_events.get(params[0]);
          return { rowCount: row ? 1 : 0, rows: row ? [row] : [] };
        }
        if (/^SELECT\b.*\bFROM\s+turn_terminals\b/i.test(norm)) {
          const row = tables.turn_terminals.get(`${params[0]}|${params[1]}|${params[2]}|${params[3]}`);
          return { rowCount: row ? 1 : 0, rows: row ? [row] : [] };
        }
        return { rowCount: 0, rows: [] };
      }),
    };
    const connectSpy = vi.spyOn(Pool.prototype, 'connect').mockImplementation((async () => mockClient) as any);
    const querySpy = vi.spyOn(Pool.prototype, 'query').mockImplementation((mockClient.query as any));
    const endSpy = vi.spyOn(Pool.prototype, 'end').mockImplementation((async () => {}) as any);
    try {
      const pgStore = await openPostgresFeedbackStore({
        kind: 'postgres', host: '127.0.0.1', port: 5432, database: 'feedback',
        user: 'botmux', schema: 'feedback_pg', passwordRef: 'env:PG_PASS',
        tls: { mode: 'disable' }, connectTimeoutMs: 1000,
      }, 'secret', 'inst-pg');
      try {
        // Backfill NULL delivery on terminal.
        const pgNull = await pgStore.recordTurnDelivery({
          botAppId: 'app_pg', sessionId: 'sid_pg', turnId: 'turn_pg_race',
          platform: 'lark', platformAppId: 'app_pg', platformMessageId: 'om_pg_race',
          dispatchAttempt: 1, content: 'pg race', cardMode: 'feedback', status: 'delivered',
        });
        expect(pgNull.nativeTurnId).toBeUndefined();
        const pgTerm = await pgStore.tryRecordTurnTerminal({
          botAppId: 'app_pg', sessionId: 'sid_pg', turnId: 'turn_pg_race', dispatchAttempt: 1,
          status: 'completed', nativeTurnId: '  nt_pg_backfill  ',
        });
        expect(pgTerm.done && pgTerm.payload?.nativeTurnId).toBe('nt_pg_backfill');
        expect((await pgStore.findDeliveryById(pgNull.deliveryId))?.nativeTurnId).toBe('nt_pg_backfill');

        // COALESCE preserves existing non-null value.
        const pgKeep = await pgStore.recordTurnDelivery({
          botAppId: 'app_pg', sessionId: 'sid_pg', turnId: 'turn_pg_keep',
          nativeTurnId: 'nt_pg_original',
          platform: 'lark', platformAppId: 'app_pg', platformMessageId: 'om_pg_keep',
          dispatchAttempt: 1, content: 'pg keep', cardMode: 'feedback', status: 'delivered',
        });
        await pgStore.recordTurnTerminal({
          botAppId: 'app_pg', sessionId: 'sid_pg', turnId: 'turn_pg_keep', dispatchAttempt: 1,
          status: 'completed', nativeTurnId: 'nt_pg_other',
        });
        expect((await pgStore.findDeliveryById(pgKeep.deliveryId))?.nativeTurnId).toBe('nt_pg_original');

        // Out-of-order terminal before delivery.
        await pgStore.recordTurnTerminal({
          botAppId: 'app_pg', sessionId: 'sid_pg', turnId: 'turn_pg_ooo', dispatchAttempt: 1,
          status: 'completed', nativeTurnId: 'nt_pg_early',
        });
        const pgOoo = await pgStore.recordTurnDelivery({
          botAppId: 'app_pg', sessionId: 'sid_pg', turnId: 'turn_pg_ooo',
          platform: 'lark', platformAppId: 'app_pg', platformMessageId: 'om_pg_ooo',
          dispatchAttempt: 1, content: 'pg ooo', cardMode: 'feedback', status: 'delivered',
        });
        expect(pgOoo.nativeTurnId).toBe('nt_pg_early');

        // Whitespace-only ignored.
        const pgBlank = await pgStore.recordTurnDelivery({
          botAppId: 'app_pg', sessionId: 'sid_pg', turnId: 'turn_pg_blank',
          platform: 'lark', platformAppId: 'app_pg', platformMessageId: 'om_pg_blank',
          dispatchAttempt: 1, content: 'pg blank', cardMode: 'card', status: 'delivered',
        });
        await pgStore.recordTurnTerminal({
          botAppId: 'app_pg', sessionId: 'sid_pg', turnId: 'turn_pg_blank', dispatchAttempt: 1,
          status: 'completed', nativeTurnId: '   ',
        });
        expect((await pgStore.findDeliveryById(pgBlank.deliveryId))?.nativeTurnId).toBeUndefined();

        // Repeat idempotent terminal: first had no nativeTurnId, second backfills deliveries & turn_terminals.
        const pgRepeat = await pgStore.recordTurnDelivery({
          botAppId: 'app_pg', sessionId: 'sid_pg', turnId: 'turn_pg_repeat',
          platform: 'lark', platformAppId: 'app_pg', platformMessageId: 'om_pg_repeat',
          dispatchAttempt: 1, content: 'pg repeat', cardMode: 'feedback', status: 'delivered',
        });
        await pgStore.recordTurnTerminal({
          botAppId: 'app_pg', sessionId: 'sid_pg', turnId: 'turn_pg_repeat', dispatchAttempt: 1,
          status: 'completed',
        });
        expect((await pgStore.findDeliveryById(pgRepeat.deliveryId))?.nativeTurnId).toBeUndefined();
        const pgRepeatCorrected = await pgStore.recordTurnTerminal({
          botAppId: 'app_pg', sessionId: 'sid_pg', turnId: 'turn_pg_repeat', dispatchAttempt: 1,
          status: 'completed', nativeTurnId: 'nt_pg_repeat_backfill',
        });
        expect(pgRepeatCorrected?.nativeTurnId).toBe('nt_pg_repeat_backfill');
        expect((await pgStore.findDeliveryById(pgRepeat.deliveryId))?.nativeTurnId).toBe('nt_pg_repeat_backfill');
        const pgRepeatCompletion = tables.turn_completion_events.get(pgRepeat.deliveryId);
        expect(JSON.parse(pgRepeatCompletion.payload_json).nativeTurnId).toBe('nt_pg_repeat_backfill');
        const pgRepeatPreserved = await pgStore.recordTurnTerminal({
          botAppId: 'app_pg', sessionId: 'sid_pg', turnId: 'turn_pg_repeat', dispatchAttempt: 1,
          status: 'completed', nativeTurnId: 'nt_pg_repeat_must_not_overwrite',
        });
        expect(pgRepeatPreserved?.nativeTurnId).toBe('nt_pg_repeat_backfill');
        expect(JSON.parse(tables.turn_completion_events.get(pgRepeat.deliveryId).payload_json).nativeTurnId).toBe('nt_pg_repeat_backfill');

        // Conflict and unresolved status must NOT backfill deliveries.native_turn_id.
        const pgConf = await pgStore.recordTurnDelivery({
          botAppId: 'app_pg', sessionId: 'sid_pg', turnId: 'turn_pg_conf',
          platform: 'lark', platformAppId: 'app_pg', platformMessageId: 'om_pg_conf',
          dispatchAttempt: 1, content: 'pg conf', cardMode: 'card', status: 'delivered',
        });
        expect(await pgStore.recordTurnTerminal({
          botAppId: 'app_pg', sessionId: 'sid_pg', turnId: 'turn_pg_conf', dispatchAttempt: 1,
          status: 'completed', nativeTurnId: 'nt_pg_skip',
        }, () => undefined)).toBeUndefined();
        expect((await pgStore.findDeliveryById(pgConf.deliveryId))?.nativeTurnId).toBeUndefined();
        await pgStore.recordTurnTerminal({
          botAppId: 'app_pg', sessionId: 'sid_pg', turnId: 'turn_pg_conf', dispatchAttempt: 1,
          status: 'completed',
        });
        await expect(pgStore.recordTurnTerminal({
          botAppId: 'app_pg', sessionId: 'sid_pg', turnId: 'turn_pg_conf', dispatchAttempt: 1,
          status: 'failed', nativeTurnId: 'nt_pg_conflict',
        })).rejects.toThrow('turn_terminal_status_conflict');
        expect((await pgStore.findDeliveryById(pgConf.deliveryId))?.nativeTurnId).toBeUndefined();

        // Verify the SQL itself enforces COALESCE + IS NULL (not just the test double).
        expect(executedPgSql.some(s => /UPDATE deliveries SET status=\$1.*native_turn_id=COALESCE\(native_turn_id,\$5\)/i.test(s))).toBe(true);
        expect(executedPgSql.some(s => /UPDATE deliveries SET native_turn_id=COALESCE\(native_turn_id,\$5\).*AND native_turn_id IS NULL/i.test(s))).toBe(true);
        expect(executedPgSql.some(s => /UPDATE turn_terminals SET native_turn_id=COALESCE\(native_turn_id,\$5\).*AND native_turn_id IS NULL/i.test(s))).toBe(true);
      } finally {
        await pgStore.close();
      }
    } finally {
      connectSpy.mockRestore();
      querySpy.mockRestore();
      endSpy.mockRestore();
    }

    // 3. Supabase DDL verification.
    const supabaseSql = feedbackSupabaseSchemaSql('feedback_pg', '54b7e556-dd56-4018-99f9-a6c84f3d5c47');
    expect(supabaseSql).toMatch(/ALTER TABLE turn_terminals ADD COLUMN IF NOT EXISTS native_turn_id TEXT;/i);
    const reconcileBlock = supabaseSql.slice(
      supabaseSql.indexOf('CREATE OR REPLACE FUNCTION feedback_reconcile'),
      supabaseSql.indexOf('CREATE OR REPLACE FUNCTION feedback_canonical_row'),
    );
    expect(reconcileBlock).toContain('effective_native_turn_id');
    expect(reconcileBlock).toContain('native_turn_id=COALESCE(');
    const recordTerminalStart = supabaseSql.indexOf("WHEN 'recordTurnTerminal' THEN");
    const recordTerminalBlock = supabaseSql.slice(
      recordTerminalStart,
      supabaseSql.indexOf("WHEN 'findDeliveryByPlatformMessage'", recordTerminalStart),
    );
    expect(recordTerminalBlock).toContain('terminal_native_turn_id');
    expect(recordTerminalBlock).toContain('UPDATE deliveries SET native_turn_id=COALESCE(');
    const indexLine = supabaseSql.split('\n').find(line => line.includes('CREATE UNIQUE INDEX IF NOT EXISTS deliveries_correlation_identity'));
    expect(indexLine).toBeDefined();
    expect(indexLine).not.toContain('native_turn_id');
  });
});

describe('dispatchAttempt isolation and SessionEventGateway safety', () => {
  it('isolates dispatchAttempt > 1 from attempt 1 across turns.sqlite, daemon cache, relayed delivery, and terminal backfill', async () => {
    const dataDir = tempDir('botmux-attempt-isolation-');
    const sessionId = '55555555-5555-4555-8555-555555555555';
    const turnId = 'om_attempt_turn';

    stageSessionTurnInbound(dataDir, sessionId, turnId, {
      via: 'lark',
      messageId: turnId,
      text: 'hello',
      placement: { kind: 'topic', rootMessageId: 'om_root_iso' },
    });
    recordSessionTurnInput({ dataDir, sessionId, turnId, input: 'hello', cliId: 'pi', cliSessionId: 'ns_iso' });

    const sent: TurnNativeAnchorMessage[] = [];
    const ds: any = {
      larkAppId: 'app_iso',
      chatId: 'oc_iso',
      cliVersion: '1.3.0',
      managedTurnOrigin: { turnId, dispatchAttempt: 1 },
      session: { sessionId, status: 'active', cliId: 'pi', cliSessionId: 'ns_iso', rootMessageId: 'om_root_iso' },
    };

    // Attempt 1 publishes anchor -> writes turns.sqlite AND daemon cache.
    expect(publishObservedTurnNativeAnchor({
      dataDir,
      sessionId,
      turnId,
      dispatchAttempt: 1,
      nativeSessionId: 'ns_iso',
      nativeTurnId: 'nt_attempt_1',
      updateAnchor: updateSessionTurnNativeAnchor,
      sendAnchor: msg => {
        sent.push(msg);
        rememberTurnNativeTurnId(ds, msg.turnId, msg.dispatchAttempt, msg.nativeTurnId);
      },
    })).toBe(true);
    expect(readSessionTurnNativeAnchor(dataDir, sessionId, turnId)?.cliEntryId).toBe('nt_attempt_1');
    expect(lookupTurnNativeTurnId(ds, turnId, 1)).toBe('nt_attempt_1');

    // Attempt 2 starts WITHOUT its own anchor yet -> must NEVER inherit attempt 1!
    expect(lookupTurnNativeTurnId(ds, turnId, 2)).toBeUndefined();

    const store = await SkillFeedbackStore.open(dataDir);
    try {
      // Attempt 1 delivery gets nt_attempt_1.
      const res1 = await recordRelayedTurnDelivery({
        ds,
        body: { messageId: 'om_att_1', content: 'attempt 1', expectedTurnId: turnId },
        store,
      });
      expect(res1.ok).toBe(true);
      expect(store.findDeliveryByPlatformMessage('lark', 'app_iso', 'om_att_1')?.nativeTurnId).toBe('nt_attempt_1');

      // Attempt 2 delivery before attempt 2 anchor arrives -> nativeTurnId stays undefined (never inherits attempt 1!).
      ds.managedTurnOrigin = { turnId, dispatchAttempt: 2 };
      const res2 = await recordRelayedTurnDelivery({
        ds,
        body: { messageId: 'om_att_2', content: 'attempt 2', expectedTurnId: turnId },
        store,
      });
      expect(res2.ok).toBe(true);
      expect(store.findDeliveryByPlatformMessage('lark', 'app_iso', 'om_att_2')?.nativeTurnId).toBeUndefined();

      // Attempt 2 anchor arrives -> updates daemon cache for attempt 2 WITHOUT overwriting attempt 1 in turns.sqlite!
      expect(publishObservedTurnNativeAnchor({
        dataDir,
        sessionId,
        turnId,
        dispatchAttempt: 2,
        nativeSessionId: 'ns_iso',
        nativeTurnId: 'nt_attempt_2',
        updateAnchor: updateSessionTurnNativeAnchor,
        sendAnchor: msg => {
          sent.push(msg);
          rememberTurnNativeTurnId(ds, msg.turnId, msg.dispatchAttempt, msg.nativeTurnId);
        },
      })).toBe(true);
      expect(readSessionTurnNativeAnchor(dataDir, sessionId, turnId)?.cliEntryId).toBe('nt_attempt_1');
      expect(lookupTurnNativeTurnId(ds, turnId, 1)).toBe('nt_attempt_1');
      expect(lookupTurnNativeTurnId(ds, turnId, 2)).toBe('nt_attempt_2');

      // Attempt 2 terminal backfills ONLY attempt 2's delivery without touching attempt 1's delivery.
      store.recordTurnTerminal({
        botAppId: 'app_iso',
        sessionId,
        turnId,
        dispatchAttempt: 2,
        status: 'completed',
        nativeTurnId: lookupTurnNativeTurnId(ds, turnId, 2),
      });
      expect(store.findDeliveryByPlatformMessage('lark', 'app_iso', 'om_att_2')?.nativeTurnId).toBe('nt_attempt_2');
      expect(store.findDeliveryByPlatformMessage('lark', 'app_iso', 'om_att_1')?.nativeTurnId).toBe('nt_attempt_1');
    } finally {
      store.close();
    }
  });

  it('SessionEventGateway, sessionEventMetadata, and SessionController admit turn_native_anchor safely across rebinds and reject stale workers', () => {
    const dataDir = tempDir('botmux-gw-anchor-');
    const store = new SessionContractStore(dataDir, 'cli_gw');
    try {
      const ref = { appId: 'cli_gw', sessionId: 'sess_gw' };
      const ds: any = {
        larkAppId: 'cli_gw',
        chatId: 'oc_gw',
        cliReadyGeneration: 0,
        session: { sessionId: 'sess_gw', larkAppId: 'cli_gw', status: 'active' },
      };
      const controller = new SessionController(ds, store);
      const bootstrap = controller.bindWorker(1);
      const liveWorker = bootstrap.worker;
      const workerScopeObj = new WorkerSessionEventScope(bootstrap.session, bootstrap.worker);
      const binding1 = workerScopeObj.beginRuntime(undefined, '100:1');
      const runtime1 = controller.reserveBinding(binding1.bindingId, liveWorker);
      controller.bindRuntime(binding1.bindingId, liveWorker, { backend: 'tmux', physicalId: '100:1', nativeSessionId: 'ns-1', proof: 'process_start' });
      workerScopeObj.assign(binding1.bindingId, runtime1);

      // Real worker sessionEventMetadata must strip runtime/execution/bindingId for turn_native_anchor.
      const sessionEventMetadata = loadWorkerFunction<(msg: any) => any>('sessionEventMetadata', {
        workerSessionEventScope: workerScopeObj,
        isStructuredNoticeProtocolMessage: () => false,
      });
      const stamped = sessionEventMetadata({
        type: 'turn_native_anchor',
        turnId: 'om_anchor_1',
        dispatchAttempt: 1,
        nativeTurnId: 'nt_anchor_1',
      });
      expect(stamped.sessionContract?.scope.runtime).toBeUndefined();
      expect(stamped.sessionContract?.scope.execution).toBeUndefined();
      expect(stamped.sessionContract?.bindingId).toBeUndefined();

      // Rebind runtime in-process, then ingest the earlier stamped turn_native_anchor: must still admit as 'worker' and never mint an execution.
      controller.reserveBinding('binding-2', liveWorker);
      controller.bindRuntime('binding-2', liveWorker, { backend: 'tmux', physicalId: '100:1', nativeSessionId: 'ns-2', proof: 'process_start' }, undefined, binding1.bindingId);
      const liveAdmit = controller.ingest(stamped, liveWorker);
      expect(liveAdmit.kind).toBe('worker');
      expect(store.executions(ref)).toHaveLength(0);

      // Stale worker channel must be rejected.
      const staleWorker = { workerId: 'worker-stale', generation: 0 };
      const gateway = new SessionEventGateway(store, ref);
      const staleAdmit = gateway.admit('turn_native_anchor', {
        version: 2,
        eventId: 'worker-stale:1',
        sequence: 1,
        session: ref,
        producer: staleWorker,
        scope: {},
      }, staleWorker);
      expect(staleAdmit).toEqual({ kind: 'reject', reason: 'runtime_scope_missing' });
    } finally {
      store.close();
    }
  });

  it('CodexBridgeQueue clears stale nativeTurnId on provisional rollback, updates on rebindStartedTurnToUser, and preserves on turn_aborted', () => {
    const queue = new CodexBridgeQueue(() => 10_000);
    queue.mark('turn_rb', 'real prompt text', 10_000);

    // 1. Provisional task_started carries a nativeTurnId, then rolls back via an unmatched terminal.
    queue.ingest([{
      uuid: 'rollout:1',
      timestampMs: 10_010,
      kind: 'turn_started',
      text: '',
      sourceSessionId: 'ns-1',
      sourceTurnId: 'prov_src_1',
      nativeTurnId: 'prov_native_1',
    }]);
    queue.ingest([{
      uuid: 'rollout:2',
      timestampMs: 10_020,
      kind: 'assistant_final',
      text: 'stale provisional output',
      sourceSessionId: 'ns-1',
      sourceTurnId: 'prov_src_1',
    }]);
    expect(queue.peek()[0]?.started).toBe(false);
    expect(queue.peek()[0]?.nativeTurnId).toBeUndefined();

    // 2. Real user record arrives with its own nativeTurnId -> must NOT be poisoned by prov_native_1.
    queue.ingest([{
      uuid: 'rollout:3',
      timestampMs: 10_030,
      kind: 'user',
      text: 'real prompt text',
      sourceSessionId: 'ns-1',
      nativeTurnId: 'real_native_2',
    }]);
    expect(queue.peek()[0]?.nativeTurnId).toBe('real_native_2');

    // 3. Replacement-transcript rebind updates nativeTurnId.
    expect(queue.rebindStartedTurnToUser('turn_rb', {
      uuid: 'rollout-new:1',
      timestampMs: 10_035,
      kind: 'user',
      text: 'real prompt text',
      sourceSessionId: 'ns-2',
      nativeTurnId: 'rebound_native_3',
    })).toBe(true);
    expect(queue.peek()[0]?.nativeTurnId).toBe('rebound_native_3');

    // 4. turn_aborted preserves nativeTurnId on the drained turn.
    queue.ingest([{
      uuid: 'rollout-new:2',
      timestampMs: 10_040,
      kind: 'turn_aborted',
      text: '',
      sourceSessionId: 'ns-2',
    }]);
    const [drained] = queue.drainEmittable();
    expect(drained?.nativeTurnId).toBe('rebound_native_3');
    expect(drained?.terminalStatus).toBe('ambiguous');
  });
});
