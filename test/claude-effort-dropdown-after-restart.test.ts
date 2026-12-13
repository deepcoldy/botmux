import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import * as registry from '../src/bot-registry.js';
import * as store from '../src/services/session-store.js';
import * as costCalculator from '../src/core/cost-calculator.js';
import {
  ClaudeModelFallbackTracker,
  drainTranscript,
  normalizeClaudeModelId,
  splitTranscriptEventsByCutoff,
  type TranscriptEvent,
} from '../src/services/claude-transcript.js';
import { applyClaudeEffortObservation } from '../src/core/claude-effort-observation.js';
import { resolveStaleWindowLaunchModel } from '../src/core/card-runtime-identity.js';
import {
  getDaemonStreamingCardUsageSnapshot,
  mergeModelFallbackObservation,
  sessionReasoningControl,
} from '../src/core/worker-pool.js';
import { buildStreamingCard } from '../src/im/lark/card-builder.js';
import { loadWorkerPoolMessageHandlers } from './helpers/worker-pool-message-harness.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const APP_ID = 'cli_restart_effort_test';
const CLAUDE_SID = 'a1b2c3d4-0000-4000-8000-000000005087';

function assistantEvent(model: string, uuid: string, timestamp?: string): TranscriptEvent {
  return {
    type: 'assistant',
    uuid,
    sessionId: CLAUDE_SID,
    ...(timestamp ? { timestamp } : {}),
    message: {
      id: `msg_${uuid}`,
      role: 'assistant',
      model,
      content: [{ type: 'text', text: `reply-${uuid}` }],
      stop_reason: 'end_turn',
    },
  };
}

function userEvent(text: string, uuid: string, timestamp?: string): TranscriptEvent {
  return {
    type: 'user',
    uuid,
    sessionId: CLAUDE_SID,
    ...(timestamp ? { timestamp } : {}),
    message: { role: 'user', content: text },
  };
}

function walkCard(node: unknown): any[] {
  if (!node || typeof node !== 'object') return [];
  return [
    node,
    ...Object.values(node).flatMap(value =>
      Array.isArray(value) ? value.flatMap(walkCard) : walkCard(value),
    ),
  ];
}

function findEffortSelect(card: any): any {
  return walkCard(card).find(
    el => el.tag === 'select_static' && el.value?.action === 'set_reasoning_effort',
  );
}

function renderCard(usage: any): any {
  return JSON.parse(buildStreamingCard(
    'sess-5087',
    'om_root_5087',
    'https://terminal.example.test/s/sess-5087',
    'Task',
    '',
    'idle',
    'claude-code',
    'hidden',
    'nonce-5087',
    undefined,
    false,
    true,
    'zh',
    undefined,
    undefined,
    false,
    usage,
  ));
}

describe('Claude effort dropdown after restart (#5087)', () => {
  let tmpDir: string;
  let prevDataDir: string;
  let jsonlPath: string;
  let botConfig: Record<string, any>;

  function appendJsonl(record: object): void {
    appendFileSync(jsonlPath, `${JSON.stringify(record)}\n`, 'utf8');
  }

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'botmux-effort-restart-'));
    prevDataDir = config.session.dataDir;
    config.session.dataDir = tmpDir;
    jsonlPath = join(tmpDir, `${CLAUDE_SID}.jsonl`);
    writeFileSync(jsonlPath, '', 'utf8');

    store.init(APP_ID);
    botConfig = { cliId: 'claude-code', backendType: 'tmux' };
    vi.spyOn(registry, 'getBot').mockImplementation(() => ({ config: botConfig }) as any);
    vi.spyOn(registry, 'resolveUsageDisplay').mockReturnValue('streaming');
    vi.spyOn(registry, 'resolveShowUsageQuota').mockReturnValue(false);
    vi.spyOn(costCalculator, 'getSessionUsageSnapshot').mockReturnValue({
      context: { usedTokens: 1200, maxTokens: 200_000, percent: 1 },
      tokens: null,
    } as any);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    config.session.dataDir = prevDataDir;
    store.init(APP_ID);
    rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('ClaudeModelFallbackTracker seeded vs live-confirmed contract', () => {
    it.each([
      { label: 'official Claude model', modelA: 'claude-opus-4-6', modelB: 'claude-sonnet-4-6' },
      { label: 'non-official custom gateway model', modelA: 'gateway/custom-claude-model-v1', modelB: 'gateway/custom-claude-model-v2' },
    ])(
      'emits the first live turn on the same model once after seed(), then dedupes steady-state turns ($label)',
      ({ modelA, modelB }) => {
        appendJsonl(userEvent('turn 1', 'u1'));
        appendJsonl(assistantEvent(modelA, 'a1'));

        const tracker = new ClaudeModelFallbackTracker();

        // 1. Historical seed from transcript tail emits modelA (worker sends with seeded: true).
        expect(tracker.seed(jsonlPath, CLAUDE_SID)).toEqual({
          claudeSessionId: CLAUDE_SID,
          servingModel: modelA,
        });

        // 2. Repeated seed (lazy baseline) remains idempotent — does not re-emit servingModel.
        expect(tracker.seed(jsonlPath, CLAUDE_SID)).toEqual({
          claudeSessionId: CLAUDE_SID,
        });

        // 3. First LIVE assistant turn with the SAME model MUST emit once (non-seeded)
        //    so daemon clears statuslineActiveModelStale.
        expect(tracker.observe([assistantEvent(modelA, 'a2')])).toEqual({
          claudeSessionId: CLAUDE_SID,
          servingModel: modelA,
        });

        // 4. Subsequent LIVE turns with the SAME model (including context-window suffix)
        //    stay deduplicated — zero event spam.
        expect(tracker.observe([assistantEvent(modelA, 'a3')])).toBeNull();
        expect(tracker.observe([assistantEvent(`${modelA}[1m]`, 'a4')])).toBeNull();

        // 5. A real model change still emits once and then dedupes.
        expect(tracker.observe([assistantEvent(modelB, 'a5')])).toEqual({
          claudeSessionId: CLAUDE_SID,
          servingModel: modelB,
        });
        expect(tracker.observe([assistantEvent(modelB, 'a6')])).toBeNull();
      },
    );

    it('keeps live-confirmed state when a later seed runs without a reset', () => {
      appendJsonl(assistantEvent('claude-opus-4-6', 'a1'));
      const tracker = new ClaudeModelFallbackTracker();
      tracker.bind(CLAUDE_SID);

      expect(tracker.observe([assistantEvent('claude-opus-4-6', 'a1')])).toEqual({
        claudeSessionId: CLAUDE_SID,
        servingModel: 'claude-opus-4-6',
      });
      // A redundant seed on the already live-confirmed session must not re-arm live emission.
      expect(tracker.seed(jsonlPath, CLAUDE_SID)).toEqual({ claudeSessionId: CLAUDE_SID });
      expect(tracker.observe([assistantEvent('claude-opus-4-6', 'a2')])).toBeNull();
    });

    it('stopBridgeWatcher resets modelFallbackTracker so in-place CLI restart re-confirms live model', () => {
      appendJsonl(assistantEvent('claude-opus-4-6', 'a1'));
      const tracker = new ClaudeModelFallbackTracker();
      tracker.bind(CLAUDE_SID);
      expect(tracker.observe([assistantEvent('claude-opus-4-6', 'a1')])).toEqual({
        claudeSessionId: CLAUDE_SID,
        servingModel: 'claude-opus-4-6',
      });

      const stopBridgeWatcher = loadWorkerFunction<() => void>('stopBridgeWatcher', {
        modelFallbackTracker: tracker,
        bridgeJsonlPath: null,
        bridgeBaselineDone: false,
        clearHerdrAdoptBridgeQuietTimer: () => {},
        bridgeWatcher: null,
        bridgeFallbackTimer: null,
        bridgeKnownSessionIds: new Set(),
        bridgeCliProvenSessionIds: new Set(),
        bridgeSecondaryPaths: new Map(),
        bridgeFingerprintScanLastMs: new Map(),
        bridgeFingerprintLastFullScanMs: new Map(),
        bridgeFingerprintLastAbstain: new Map(),
        settleUnreadClaudeTurnLookOnTeardown: () => {},
        bridgeBlindTurnWatch: { reset: () => {} },
        bridgeQueue: { clearPending: () => {} },
        beginNewBridgeTranscriptGeneration: () => {},
        bridgeRestoreGate: { markGenerationRetired: () => {} },
        resetThinkingChannel: () => {},
      });

      stopBridgeWatcher();

      // After in-place restart on the SAME Claude session, seed() marks the model as seeded
      // and the first post-restart live turn emits non-seeded once.
      expect(tracker.seed(jsonlPath, CLAUDE_SID)).toEqual({
        claudeSessionId: CLAUDE_SID,
        servingModel: 'claude-opus-4-6',
      });
      expect(tracker.observe([assistantEvent('claude-opus-4-6', 'a2')])).toEqual({
        claudeSessionId: CLAUDE_SID,
        servingModel: 'claude-opus-4-6',
      });
      expect(tracker.observe([assistantEvent('claude-opus-4-6', 'a3')])).toBeNull();
    });

    it('cutoff observe still folds pre-cutoff fallback records while gating history models', () => {
      const cutoffMs = Date.parse('2026-04-01T10:00:30.000Z');
      // A session-scoped switch record can sit beyond the bounded seed tail in a
      // long-lived transcript; narrowing the feed to live events alone would drop it.
      const deepRecord: TranscriptEvent = {
        type: 'system',
        subtype: 'model_fallback',
        uuid: 'deep-rec-1',
        sessionId: CLAUDE_SID,
        timestamp: '2026-04-01T09:00:00.000Z',
        originalModel: 'claude-fable-5',
        fallbackModel: 'claude-sonnet-4-6',
        trigger: 'rate_limit',
      } as unknown as TranscriptEvent;
      const historyAssistant = assistantEvent('claude-sonnet-4-6', 'old-a', '2026-04-01T10:00:05.000Z');

      const tracker = new ClaudeModelFallbackTracker();
      tracker.bind(CLAUDE_SID);
      const obs = tracker.observe([deepRecord, historyAssistant], { liveSinceCutoffMs: cutoffMs });

      // The record is recovered from history...
      expect(obs?.fallback).toMatchObject({ uuid: 'deep-rec-1', kind: 'unavailable' });
      // ...but the pre-cutoff assistant model is not treated as live proof.
      expect(obs?.servingModel).toBeUndefined();
      // The history model did not consume the one-shot: the first later live
      // turn on the same model still ships once.
      expect(tracker.observe([assistantEvent('claude-sonnet-4-6', 'new-a', '2026-04-01T10:01:00.000Z')])).toEqual({
        claudeSessionId: CLAUDE_SID,
        servingModel: 'claude-sonnet-4-6',
      });
    });
  });

  describe('Full restart end-to-end replay (transcript -> tracker -> worker-pool -> Feishu card)', () => {
    it.each([
      {
        label: 'official Claude model (worker refork restart)',
        modelId: 'claude-opus-4-6',
        configuredModel: undefined as string | undefined,
        inPlaceRestart: false,
      },
      {
        label: 'official Claude model (in-place restart)',
        modelId: 'claude-opus-4-6',
        configuredModel: undefined as string | undefined,
        inPlaceRestart: true,
      },
      {
        label: 'non-official custom model ID (default/unconfigured launch model)',
        modelId: 'gateway/Custom-Claude-Opus-4.6',
        configuredModel: undefined as string | undefined,
        inPlaceRestart: false,
      },
      {
        label: 'non-official custom model ID (configured on bot/session)',
        modelId: 'ep-20260401-custom-claude',
        configuredModel: 'ep-20260401-custom-claude',
        inPlaceRestart: true,
      },
    ])(
      'restores card effort dropdown initial_option after restart on the first live turn ($label)',
      ({ modelId, configuredModel, inPlaceRestart }) => {
        if (configuredModel) botConfig.model = configuredModel;

        const session = store.createSession('oc_chat_5087', 'om_root_5087', 'topic');
        Object.assign(session, {
          larkAppId: APP_ID,
          cliId: 'claude-code',
          cliSessionId: CLAUDE_SID,
          backendType: 'tmux',
          workerGeneration: 1,
          ...(configuredModel ? { model: configuredModel } : {}),
        });
        store.updateSession(session);

        const worker: any = { killed: false, send: vi.fn() };
        const patchSpy = vi.fn();
        const ds: any = {
          larkAppId: APP_ID,
          chatId: 'oc_chat_5087',
          workingDir: tmpDir,
          session,
          worker,
          workerReady: true,
          cliReady: true,
          workerGeneration: 1,
          lastScreenStatus: 'idle',
          initConfig: {
            cliId: 'claude-code',
            backendType: 'tmux',
            ...(configuredModel ? { model: configuredModel } : {}),
          },
          localProcessAttestation: { cliSpawnGeneration: 1 },
        };

        const handleWorkerMessage = loadWorkerPoolMessageHandlers(
          ['local_process_attestation', 'claude_effort', 'model_fallback'],
          {
            ds,
            worker,
            workerGeneration: 1,
            effectiveCliId: 'claude-code',
            resolveStaleWindowLaunchModel,
            mergeModelFallbackObservation,
            normalizeClaudeModelId,
            applyClaudeEffortObservation,
            persistStreamCardState: () => {},
            scheduleActiveRuntimePatch: patchSpy,
            sessionStore: { updateSession: vi.fn() },
            config: { terminalEffortWriteback: false },
          },
        );

        // ── Turn 1 (pre-restart) on disk ─────────────────────────────────────
        appendJsonl(userEvent('hello before restart', 'u1', '2026-04-01T10:00:00.000Z'));
        appendJsonl(assistantEvent(modelId, 'a1', '2026-04-01T10:00:05.000Z'));

        let tracker = new ClaudeModelFallbackTracker();
        tracker.bind(CLAUDE_SID);
        const turn1Drain = drainTranscript(jsonlPath, 0);
        const turn1Obs = tracker.observe(turn1Drain.events);
        expect(turn1Obs).toEqual({ claudeSessionId: CLAUDE_SID, servingModel: modelId });

        handleWorkerMessage({ type: 'claude_effort', claudeSessionId: CLAUDE_SID, reasoningEffort: 'high' });
        handleWorkerMessage({ type: 'model_fallback', ...turn1Obs! });

        expect(ds.statuslineActiveModelStale).toBe(false);
        expect(ds.activeReasoningEffort).toBe('high');
        expect(sessionReasoningControl(ds)).toMatchObject({ selected: 'high', pending: false });

        const preRestartCard = renderCard(getDaemonStreamingCardUsageSnapshot(ds, 'claude-code'));
        expect(findEffortSelect(preRestartCard)?.initial_option).toBe('high');

        // ── Click "🔄 重启 Claude": fresh CLI spawn invalidates activeModel ──
        handleWorkerMessage({
          type: 'local_process_attestation',
          backendType: 'tmux',
          credentialIsolated: false,
          cliSpawnGeneration: 2,
          statuslineLaunchGen: 'gen-restart-2',
        });
        expect(ds.statuslineActiveModelStale).toBe(true);

        // Bridge baseline on restarted CLI: either fresh worker tracker or in-place reset.
        if (inPlaceRestart) {
          tracker.reset();
        } else {
          tracker = new ClaudeModelFallbackTracker();
        }
        const seededObs = tracker.seed(jsonlPath, CLAUDE_SID);
        expect(seededObs).toEqual({ claudeSessionId: CLAUDE_SID, servingModel: modelId });

        // Feed seeded model_fallback into real worker-pool handler.
        handleWorkerMessage({ type: 'model_fallback', ...seededObs, seeded: true });

        // Stale fence MUST remain raised while only historical seed has been seen.
        expect(ds.statuslineActiveModelStale).toBe(true);
        expect(ds.activeModelFromSeed).toBe(true);
        expect(sessionReasoningControl(ds)?.selected).toBeUndefined();

        const preLiveUsage = getDaemonStreamingCardUsageSnapshot(ds, 'claude-code');
        // Footer still shows observed effort ('high'), while dropdown stays unconfirmed until live turn.
        expect(preLiveUsage.reasoningEffort).toBe('high');
        expect(findEffortSelect(renderCard(preLiveUsage))?.initial_option).toBeUndefined();

        // ── Turn 2 (post-restart live turn with the SAME model) ──────────────
        patchSpy.mockClear();
        const baselineOffset = turn1Drain.newOffset;
        appendJsonl(userEvent('continue after restart', 'u2', '2026-04-01T10:01:00.000Z'));
        appendJsonl(assistantEvent(modelId, 'a2', '2026-04-01T10:01:04.000Z'));

        const turn2Drain = drainTranscript(jsonlPath, baselineOffset);
        const turn2Obs = tracker.observe(turn2Drain.events);

        // Feed live (non-seeded) model_fallback into real worker-pool handler when emitted.
        if (turn2Obs) {
          handleWorkerMessage({ type: 'model_fallback', ...turn2Obs });
        }

        // Stale fence clears, immediate card patch fires, and dropdown populates!
        const postLiveUsage = getDaemonStreamingCardUsageSnapshot(ds, 'claude-code');
        const postLiveCard = renderCard(postLiveUsage);
        const effortSelect = findEffortSelect(postLiveCard);
        expect(ds.statuslineActiveModelStale).toBe(false);
        expect(ds.activeModelFromSeed).toBe(false);
        expect(effortSelect?.initial_option).toBe('high');
        expect(turn2Obs).toEqual({ claudeSessionId: CLAUDE_SID, servingModel: modelId });
        expect(patchSpy).toHaveBeenCalledTimes(1);
        expect(sessionReasoningControl(ds)).toMatchObject({ selected: 'high', pending: false });
        expect(effortSelect.options).toContainEqual({
          text: { tag: 'plain_text', content: '思考强度: 高' },
          value: 'high',
        });

        // ── Turn 3 (steady state on SAME model) must NOT spam model_fallback ─
        appendJsonl(userEvent('steady state turn', 'u3', '2026-04-01T10:02:00.000Z'));
        appendJsonl(assistantEvent(modelId, 'a3', '2026-04-01T10:02:03.000Z'));
        const turn3Drain = drainTranscript(jsonlPath, turn2Drain.newOffset);
        expect(tracker.observe(turn3Drain.events)).toBeNull();
      },
    );

    it('fingerprint switch folds the whole drain with a cutoff so history models do not confirm live', () => {
      const cutoffMs = Date.parse('2026-04-01T10:00:30.000Z');
      appendJsonl(userEvent('historical prompt', 'u-hist', '2026-04-01T10:00:00.000Z'));
      appendJsonl(assistantEvent('claude-sonnet-4-6', 'a-hist', '2026-04-01T10:00:05.000Z'));

      const tracker = new ClaudeModelFallbackTracker();
      const observedCalls: Array<{ events: TranscriptEvent[]; cutoff?: number }> = [];
      const scope: Record<string, any> = {
        bridgeJsonlPath: null,
        bridgeJsonlDir: null,
        bridgeBaselineDone: false,
        bridgeOffset: 0,
        bridgeWatcher: null,
        bridgeFallbackTimer: null,
        recordBackgroundTranscriptRotation: () => {},
        bindModelRequestClockToTranscript: () => {},
        drainTranscript,
        splitTranscriptEventsByCutoff,
        beginNewBridgeTranscriptGeneration: () => {},
        bridgeQueue: { absorb: () => {} },
        ingestClaudeSwitchLiveAndSettleUnreadTurn: () => {},
        seedModelFallbackFromTranscript: () => { tracker.seed(jsonlPath, CLAUDE_SID); },
        observeModelFallbackEvents: (_path: string, events: TranscriptEvent[], options?: { liveSinceCutoffMs?: number }) => {
          observedCalls.push({ events, cutoff: options?.liveSinceCutoffMs });
          tracker.observe(events, options);
        },
        modelRequestClock: { observe: () => {} },
        bridgeRememberSessionIdForPath: () => {},
        sessionIdFromJsonlPath: () => CLAUDE_SID,
        bridgeMarkStalePidStateForAcceptedSid: () => {},
        fsWatch: () => ({ close() {} }),
        syncBackgroundTaskPinsToDaemon: () => {},
        log: () => {},
      };

      const bridgeApplyFingerprintSwitch = loadWorkerFunction<(m: string, r: string, c: number) => void>(
        'bridgeApplyFingerprintSwitch',
        scope,
      );
      bridgeApplyFingerprintSwitch(jsonlPath, 'switch_test', cutoffMs);

      // The whole drain is folded (so switch records beyond the seed bound are
      // recovered) but the cutoff is passed through to gate serving models.
      expect(observedCalls).toHaveLength(1);
      expect(observedCalls[0].events).toHaveLength(2);
      expect(observedCalls[0].cutoff).toBe(cutoffMs);
      // The pre-cutoff historical model did NOT consume the one-shot: the first
      // real post-cutoff live turn on the same model still emits once.
      expect(tracker.observe([assistantEvent('claude-sonnet-4-6', 'a-live', '2026-04-01T10:01:00.000Z')])).toEqual({
        claudeSessionId: CLAUDE_SID,
        servingModel: 'claude-sonnet-4-6',
      });
    });

    it('fd/mtime rotation switch folds the whole drain with a cutoff for live gating', () => {
      const cutoffMs = Date.parse('2026-04-01T10:00:30.000Z');
      appendJsonl(assistantEvent('claude-sonnet-4-6', 'r-hist', '2026-04-01T10:00:05.000Z'));

      const tracker = new ClaudeModelFallbackTracker();
      const observedCalls: Array<{ events: TranscriptEvent[]; cutoff?: number }> = [];
      const scope: Record<string, any> = {
        bridgeJsonlPath: null,
        bridgeJsonlDir: tmpDir,
        bridgeBaselineDone: false,
        bridgeOffset: 0,
        bridgeWatcher: null,
        bridgeFallbackTimer: null,
        recordBackgroundTranscriptRotation: () => {},
        bindModelRequestClockToTranscript: () => {},
        drainTranscript,
        splitTranscriptEventsByCutoff,
        beginNewBridgeTranscriptGeneration: () => {},
        bridgeQueue: { absorb: () => {}, ingest: () => {} },
        ingestClaudeSwitchLiveAndSettleUnreadTurn: () => {},
        seedModelFallbackFromTranscript: () => { tracker.seed(jsonlPath, CLAUDE_SID); },
        observeModelFallbackEvents: (_path: string, events: TranscriptEvent[], options?: { liveSinceCutoffMs?: number }) => {
          observedCalls.push({ events, cutoff: options?.liveSinceCutoffMs });
          tracker.observe(events, options);
        },
        modelRequestClock: { observe: () => {} },
        bridgeRememberSessionIdForPath: () => {},
        sessionIdFromJsonlPath: () => CLAUDE_SID,
        retainSecondaryPathIfStillReferenced: () => {},
        supersedeBackgroundAuthorityHold: () => {},
        backgroundAuthorityHold: {
          isBackgroundHeld: () => false,
          noteDurationMarkerObserved: () => {},
          recordHistoricalSettlement: () => {},
          seedPreexistingLiveTasks: () => {},
        },
        backgroundTaskTracker: { observe: () => {}, liveTaskIds: () => [] },
        observeClaudeBackgroundTasks: () => {},
        fsWatch: () => ({ close() {} }),
        performBridgeIngestAndScheduleQuietEmit: () => {},
        log: () => {},
      };

      const performRotationSwitch = loadWorkerFunction<(newPath: string, cutoffMs: number, reason: string) => void>(
        'performRotationSwitch',
        scope,
      );
      performRotationSwitch(jsonlPath, cutoffMs, 'switch_test');

      // Same contract as the fingerprint switch: full drain + cutoff passed.
      expect(observedCalls).toHaveLength(1);
      expect(observedCalls[0].events).toHaveLength(1);
      expect(observedCalls[0].cutoff).toBe(cutoffMs);
      // Pre-cutoff history model did not consume the one-shot; the first live
      // post-cutoff turn on the same model still emits once.
      expect(tracker.observe([assistantEvent('claude-sonnet-4-6', 'r-live', '2026-04-01T10:01:00.000Z')])).toEqual({
        claudeSessionId: CLAUDE_SID,
        servingModel: 'claude-sonnet-4-6',
      });
    });
  });
});
