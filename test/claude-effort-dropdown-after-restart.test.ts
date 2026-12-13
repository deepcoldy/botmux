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

    it('live-proof floor keeps deep records but rejects pre-floor / untimestamped models', () => {
      const floorMs = Date.parse('2026-04-01T10:00:30.000Z');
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
      // No timestamp: under a floor this must NOT be accepted as live proof.
      const untimestampedAssistant = assistantEvent('claude-sonnet-4-6', 'no-ts');

      const tracker = new ClaudeModelFallbackTracker();
      tracker.bind(CLAUDE_SID);
      tracker.advanceLiveProofFloor(floorMs);
      const obs = tracker.observe([deepRecord, historyAssistant, untimestampedAssistant]);

      // The record is recovered from history...
      expect(obs?.fallback).toMatchObject({ uuid: 'deep-rec-1', kind: 'unavailable' });
      // ...but pre-floor and untimestamped assistant models are not live proof.
      expect(obs?.servingModel).toBeUndefined();

      // The floor persists on the tracker: a truncation-driven offset-0 replay
      // (a plain observe with no options) is gated the same way.
      const shrinkReplay = tracker.observe([historyAssistant]);
      expect(shrinkReplay).toBeNull();

      // A genuine post-floor turn still ships once and clears the fence.
      expect(tracker.observe([assistantEvent('claude-sonnet-4-6', 'new-a', '2026-04-01T10:01:00.000Z')])).toEqual({
        claudeSessionId: CLAUDE_SID,
        servingModel: 'claude-sonnet-4-6',
      });
    });

    it('P2-1 R3: floor at spawn start admits the first answer written before watcher attach', () => {
      // CLI spawns at t=0 and writes its first answer at 0.5s; the watcher
      // attaches at 1s. The floor must be the spawn/process boundary (0), not
      // the attach time (1s), otherwise that real first proof is rejected and
      // the offset has already advanced so it can never be recovered.
      const spawnMs = Date.parse('2026-04-01T10:00:00.000Z');
      const firstAnswer = assistantEvent('claude-opus-4-6', 'first-0.5s', '2026-04-01T10:00:00.500Z');
      const tracker = new ClaudeModelFallbackTracker();
      tracker.bind(CLAUDE_SID);
      tracker.advanceLiveProofFloor(spawnMs);
      expect(tracker.observe([firstAnswer])).toEqual({
        claudeSessionId: CLAUDE_SID, servingModel: 'claude-opus-4-6',
      });
    });

    it('advanceLiveProofFloor is monotonic and reset clears it', () => {
      const tracker = new ClaudeModelFallbackTracker();
      tracker.bind(CLAUDE_SID);
      tracker.advanceLiveProofFloor(1000);
      tracker.advanceLiveProofFloor(500); // lower bound ignored
      // 900 <= 1000 floor -> excluded
      expect(tracker.observe([assistantEvent('m', 'a', new Date(900).toISOString())])).toBeNull();
      tracker.reset();
      // reset drops the floor: the same event is now live.
      expect(tracker.observe([assistantEvent('m', 'a', new Date(900).toISOString())])).toEqual({
        claudeSessionId: CLAUDE_SID,
        servingModel: 'm',
      });
    });

    it('P2-1: binding a new native session preserves the process-generation floor', () => {
      const oldSid = CLAUDE_SID;
      const newSid = 'd4d4d4d4-0000-4000-8000-000000005175';
      const tracker = new ClaudeModelFallbackTracker();
      tracker.bind(oldSid);
      // Watcher/CLI generation floor is stronger (10s) than the switch cutoff (5s).
      tracker.advanceLiveProofFloor(Date.parse('2026-04-01T10:00:10.000Z'));
      // seed() on the new SID goes through bind()->session reset; the floor survives.
      expect(tracker.bind(newSid)).toBe(true);
      // A 7.5s history reply is after the 5s cutoff but before the 10s floor: rejected.
      const hist = assistantEvent('claude-sonnet-4-6', 'h75', '2026-04-01T10:00:07.500Z');
      expect(tracker.observe([hist])).toBeNull();
      // The genuine 12s live reply emits once.
      expect(tracker.observe([assistantEvent('claude-sonnet-4-6', 'live12', '2026-04-01T10:00:12.000Z')])).toEqual({
        claudeSessionId: newSid, servingModel: 'claude-sonnet-4-6',
      });
    });

    it('P2-2: a fresh-spawn reset (crash-diagnostic retry) re-arms same-model proof', () => {
      // Reproduces the bypassed respawn sequence: old generation went live on A,
      // then a direct spawnCli without killCli must reset dedupe so the new
      // generation's first same-model proof is not swallowed.
      const tracker = new ClaudeModelFallbackTracker();
      tracker.bind(CLAUDE_SID);
      tracker.advanceLiveProofFloor(Date.parse('2026-04-01T10:00:00.000Z'));
      expect(tracker.observe([assistantEvent('claude-opus-4-6', 'old-live', '2026-04-01T10:01:00.000Z')])).toEqual({
        claudeSessionId: CLAUDE_SID, servingModel: 'claude-opus-4-6',
      });
      // spawnCli's per-generation reset clears dedupe + floor.
      tracker.reset();
      // New watcher establishes a fresh floor; seed may be empty/historical.
      tracker.advanceLiveProofFloor(Date.parse('2026-04-01T10:05:00.000Z'));
      // First post-floor same-model live turn must emit (not deduped to null).
      expect(tracker.observe([assistantEvent('claude-opus-4-6', 'new-live', '2026-04-01T10:06:00.000Z')])).toEqual({
        claudeSessionId: CLAUDE_SID, servingModel: 'claude-opus-4-6',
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
        // Assert the behavior (a high option exists and is selected), not the localized label.
        expect(effortSelect.options?.some((o: any) => o?.value === 'high')).toBe(true);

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
      const advanceSpy = vi.spyOn(tracker, 'advanceLiveProofFloor');
      const observedBatches: TranscriptEvent[][] = [];
      const observedFloors: Array<number | undefined> = [];
      const observedResults: Array<ReturnType<ClaudeModelFallbackTracker['observe']>> = [];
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
        observeModelFallbackEvents: (_path: string, events: TranscriptEvent[], options?: { liveFloorMs?: number }) => {
          observedBatches.push(events);
          observedFloors.push(options?.liveFloorMs);
          if (options?.liveFloorMs !== undefined) tracker.advanceLiveProofFloor(options.liveFloorMs);
          observedResults.push(tracker.observe(events));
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

      // The switch passes the cutoff as the live floor to the wrapper.
      expect(observedFloors).toEqual([cutoffMs]);
      expect(advanceSpy).toHaveBeenCalledWith(cutoffMs);
      // The whole drain is folded (so switch records beyond the seed bound are
      // recovered); the pre-cutoff model yields no live observation.
      expect(observedBatches).toHaveLength(1);
      expect(observedBatches[0]).toHaveLength(2);
      expect(observedResults[0]).toBeNull();
      // Therefore the first real post-cutoff live turn on the same model emits once.
      expect(tracker.observe([assistantEvent('claude-sonnet-4-6', 'a-live', '2026-04-01T10:01:00.000Z')])).toEqual({
        claudeSessionId: CLAUDE_SID,
        servingModel: 'claude-sonnet-4-6',
      });
    });

    it('fd/mtime rotation switch folds the whole drain with a cutoff for live gating', () => {
      const cutoffMs = Date.parse('2026-04-01T10:00:30.000Z');
      appendJsonl(assistantEvent('claude-sonnet-4-6', 'r-hist', '2026-04-01T10:00:05.000Z'));

      const tracker = new ClaudeModelFallbackTracker();
      const advanceSpy = vi.spyOn(tracker, 'advanceLiveProofFloor');
      const observedBatches: TranscriptEvent[][] = [];
      const observedFloors: Array<number | undefined> = [];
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
        observeModelFallbackEvents: (_path: string, events: TranscriptEvent[], options?: { liveFloorMs?: number }) => {
          observedBatches.push(events);
          observedFloors.push(options?.liveFloorMs);
          if (options?.liveFloorMs !== undefined) tracker.advanceLiveProofFloor(options.liveFloorMs);
          tracker.observe(events);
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

      // Same contract as the fingerprint switch: floor option + full drain.
      expect(observedFloors).toEqual([cutoffMs]);
      expect(advanceSpy).toHaveBeenCalledWith(cutoffMs);
      expect(observedBatches).toHaveLength(1);
      expect(observedBatches[0]).toHaveLength(1);
      // Pre-cutoff history model did not consume the one-shot; the first live
      // post-cutoff turn on the same model still emits once.
      expect(tracker.observe([assistantEvent('claude-sonnet-4-6', 'r-live', '2026-04-01T10:01:00.000Z')])).toEqual({
        claudeSessionId: CLAUDE_SID,
        servingModel: 'claude-sonnet-4-6',
      });
    });
  });
});

describe('PR #5175 review edge regressions (generation/session/floor)', () => {
  function makeHandler(names: string[], scope: Record<string, any>) {
    const worker: any = { killed: false, send: vi.fn() };
    const ds: any = scope.ds;
    ds.worker = worker;
    ds.workerGeneration = 1;
    ds.session.workerGeneration = 1;
    return { worker, handle: loadWorkerPoolMessageHandlers(names, { worker, workerGeneration: 1, ...scope }), ds };
  }

  it('P2-4: a live proof for spawn G before its late attestation must not be re-armed', () => {
    const ds: any = {
      larkAppId: APP_ID, chatId: 'oc', session: { sessionId: 's', cliSessionId: CLAUDE_SID, workerGeneration: 1 },
      activeModel: 'claude-sonnet-4-6', statuslineActiveModelStale: false,
      localProcessAttestation: { cliSpawnGeneration: 1 },
    };
    const { handle } = makeHandler(['local_process_attestation', 'model_fallback'], {
      ds, effectiveCliId: 'claude-code',
      resolveStaleWindowLaunchModel, mergeModelFallbackObservation, normalizeClaudeModelId: (m: string) => m,
      applyClaudeEffortObservation, persistStreamCardState: () => {}, scheduleActiveRuntimePatch: vi.fn(),
      sessionStore: { updateSession: vi.fn() }, config: { terminalEffortWriteback: false },
    });

    // Live proof for generation 2 arrives while the daemon still holds gen 1 attestation.
    handle({ type: 'model_fallback', claudeSessionId: CLAUDE_SID, servingModel: 'claude-sonnet-4-6', cliSpawnGeneration: 2 });
    expect(ds.statuslineActiveModelStale).toBe(false);

    // The delayed gen-2 attestation lands: must NOT re-arm the fence.
    handle({ type: 'local_process_attestation', backendType: 'tmux', cliSpawnGeneration: 2 });
    expect(ds.statuslineActiveModelStale).toBe(false);

    // A genuinely newer generation with no live proof still arms.
    handle({ type: 'local_process_attestation', backendType: 'tmux', cliSpawnGeneration: 3 });
    expect(ds.statuslineActiveModelStale).toBe(true);
  });

  it('P2-3: a native episode change drops stale effort and patches the runtime card', () => {
    const runtimePatch = vi.fn();
    const ds: any = {
      session: { cliSessionId: 'old-sid', workerGeneration: 1, pendingForkSession: undefined, titleSource: 'cli' },
      activeReasoningEffort: 'high',
    };
    const handle = loadWorkerPoolMessageHandlers(['cli_session_id'], {
      ds, effectiveCliId: 'claude-code', isLocalCliOpenReady: () => false,
      sessionStore: { updateSession: vi.fn() }, recordOwnershipForDaemonSession: vi.fn(),
      noteProjectAssociationChanged: vi.fn(), managedAuxUiSuppressed: () => true,
      syncAntigravityGroupTitle: vi.fn(), cliAutoTitlePoller: { trigger: vi.fn() },
      scheduleStreamingCardTitlePatch: () => false, // auto-title path is a no-op here
      scheduleActiveRuntimePatch: runtimePatch,
    });

    handle({ type: 'cli_session_id', cliSessionId: 'new-sid' });
    expect(ds.session.cliSessionId).toBe('new-sid');
    expect(ds.activeReasoningEffort).toBeUndefined();
    // Even when the title patch is suppressed, the runtime card must refresh.
    expect(runtimePatch).toHaveBeenCalledTimes(1);

    // Same-id refresh is not an episode change: a fresh observation is retained
    // and no extra runtime patch is forced by the clearing branch.
    runtimePatch.mockClear();
    ds.activeReasoningEffort = 'high';
    handle({ type: 'cli_session_id', cliSessionId: 'new-sid' });
    expect(ds.activeReasoningEffort).toBe('high');
    expect(runtimePatch).not.toHaveBeenCalled();
  });

  it('P2-4: warm reattach / folded same-gen rollback cannot restore stale over a live proof', () => {
    for (const shape of ['reattach', 'folded'] as const) {
      const runtimePatch = vi.fn();
      const ds: any = {
        larkAppId: APP_ID, chatId: 'oc', session: { sessionId: 's', cliSessionId: CLAUDE_SID, workerGeneration: 1 },
        activeModel: 'claude-sonnet-4-6', statuslineActiveModelStale: false, activeModelFromSeed: false,
        localProcessAttestation: { cliSpawnGeneration: 2 },
        // Speculative snapshot taken before the live proof.
        statuslineLaunchFenceRollback: { launchGen: 'g', notBeforeMs: 1, activeModelStale: true, activeModelFromSeed: true },
        modelLiveProofWorkerGeneration: 1, modelLiveProofSpawnGeneration: 2,
        modelLiveProofClaudeSessionId: CLAUDE_SID,
      };
      const handle = makeHandler(['local_process_attestation', 'model_fallback'], {
        ds, effectiveCliId: 'claude-code',
        resolveStaleWindowLaunchModel, mergeModelFallbackObservation, normalizeClaudeModelId: (m: string) => m,
        applyClaudeEffortObservation, persistStreamCardState: () => {}, scheduleActiveRuntimePatch: runtimePatch,
        sessionStore: { updateSession: vi.fn() }, config: { terminalEffortWriteback: false },
      }).handle;

      if (shape === 'reattach') {
        handle({ type: 'local_process_attestation', backendType: 'tmux', cliSpawnGeneration: 2, statuslineReattach: true });
      } else {
        // same generation as the held attestation -> folded-restart reconciliation
        handle({ type: 'local_process_attestation', backendType: 'tmux', cliSpawnGeneration: 2 });
      }
      expect(ds.statuslineActiveModelStale, `${shape} stale`).toBe(false);
      expect(ds.activeModelFromSeed, `${shape} fromSeed`).toBe(false);
      expect(ds.statuslineLaunchFenceRollback, `${shape} rollback consumed`).toBeUndefined();
    }
  });

  it('P2-4b: a proof for session A does not exempt a same-spawn attestation after moving to B', () => {
    const sidA = CLAUDE_SID;
    const sidB = 'e5e5e5e5-0000-4000-8000-000000005175';
    const ds: any = {
      larkAppId: APP_ID, chatId: 'oc', session: { sessionId: 's', cliSessionId: sidA, workerGeneration: 1 },
      activeModel: 'claude-sonnet-4-6', statuslineActiveModelStale: false,
      localProcessAttestation: { cliSpawnGeneration: 1 },
    };
    const handle = makeHandler(['local_process_attestation', 'model_fallback', 'cli_session_id'], {
      ds, effectiveCliId: 'claude-code',
      resolveStaleWindowLaunchModel, mergeModelFallbackObservation, normalizeClaudeModelId: (m: string) => m,
      applyClaudeEffortObservation, persistStreamCardState: () => {}, scheduleActiveRuntimePatch: vi.fn(),
      sessionStore: { updateSession: vi.fn() }, config: { terminalEffortWriteback: false },
      isLocalCliOpenReady: () => false, recordOwnershipForDaemonSession: vi.fn(),
      noteProjectAssociationChanged: vi.fn(), managedAuxUiSuppressed: () => true,
      syncAntigravityGroupTitle: vi.fn(), cliAutoTitlePoller: { trigger: vi.fn() },
      scheduleStreamingCardTitlePatch: vi.fn(),
    }).handle;

    // Live proof for spawn 2 while still on session A.
    handle({ type: 'model_fallback', claudeSessionId: sidA, servingModel: 'claude-sonnet-4-6', cliSpawnGeneration: 2 });
    expect(ds.statuslineActiveModelStale).toBe(false);
    // Native episode moves to B (clears the A proof correlation).
    handle({ type: 'cli_session_id', cliSessionId: sidB });
    expect(ds.session.cliSessionId).toBe(sidB);
    // Late gen-2 attestation must re-arm stale for B, not inherit A's proof.
    handle({ type: 'local_process_attestation', backendType: 'tmux', cliSpawnGeneration: 2 });
    expect(ds.statuslineActiveModelStale).toBe(true);
  });

  it('P2-3b: a throwing runtime patch still commits the native session migration', () => {
    const updateSession = vi.fn();
    const ds: any = {
      session: { cliSessionId: 'old-sid', workerGeneration: 1, pendingForkSession: true, titleSource: 'cli' },
      activeReasoningEffort: 'high',
    };
    const handle = loadWorkerPoolMessageHandlers(['cli_session_id'], {
      ds, effectiveCliId: 'claude-code', isLocalCliOpenReady: () => false,
      sessionStore: { updateSession }, recordOwnershipForDaemonSession: vi.fn(),
      noteProjectAssociationChanged: vi.fn(), managedAuxUiSuppressed: () => true,
      syncAntigravityGroupTitle: vi.fn(), cliAutoTitlePoller: { trigger: vi.fn() },
      scheduleStreamingCardTitlePatch: vi.fn(),
      scheduleActiveRuntimePatch: () => { throw new Error('card-build-failed'); },
      logger: { warn: vi.fn() }, t: '5175-test',
    });

    expect(() => handle({ type: 'cli_session_id', cliSessionId: 'new-sid' })).not.toThrow();
    // Core migration committed despite the card patch failure.
    expect(ds.session.cliSessionId).toBe('new-sid');
    expect(ds.session.pendingForkSession).toBeUndefined();
    expect(ds.activeReasoningEffort).toBeUndefined();
    expect(updateSession).toHaveBeenCalledWith(ds.session);
  });

  it('real observeModelFallbackEvents wrapper binds, forwards events and raises the floor', () => {
    const observe = vi.fn(() => null);
    const advanceFloor = vi.fn();
    const tracker: any = { boundClaudeSessionId: CLAUDE_SID, observe, bind: vi.fn(() => false), advanceLiveProofFloor: advanceFloor };
    const report = vi.fn();
    const fn = loadWorkerFunction<(p: string, e: TranscriptEvent[], o?: { liveFloorMs?: number }) => void>('observeModelFallbackEvents', {
      lastInitConfig: { cliId: 'claude-code' },
      modelFallbackTracker: tracker,
      sessionIdFromJsonlPath: () => CLAUDE_SID,
      reportModelFallbackObservation: report,
      bridgeJsonlPath: `/data/${CLAUDE_SID}.jsonl`,
    });
    const events = [assistantEvent('claude-sonnet-4-6', 'x1', '2026-04-01T10:01:00.000Z')];
    fn(`/data/${CLAUDE_SID}.jsonl`, events, { liveFloorMs: 12345 });
    expect(advanceFloor).toHaveBeenCalledWith(12345);
    expect(observe).toHaveBeenCalledExactlyOnceWith(events);
    expect(report).toHaveBeenCalledWith(null);
  });

  it('wrapper raises the floor even for an empty batch (ordering regression)', () => {
    const observe = vi.fn(() => null);
    const advanceFloor = vi.fn();
    const tracker: any = { boundClaudeSessionId: CLAUDE_SID, observe, bind: vi.fn(), advanceLiveProofFloor: advanceFloor };
    const fn = loadWorkerFunction<(p: string, e: TranscriptEvent[], o?: { liveFloorMs?: number }) => void>('observeModelFallbackEvents', {
      lastInitConfig: { cliId: 'claude-code' },
      modelFallbackTracker: tracker,
      sessionIdFromJsonlPath: () => CLAUDE_SID,
      reportModelFallbackObservation: vi.fn(),
      bridgeJsonlPath: `/data/${CLAUDE_SID}.jsonl`,
    });
    fn(`/data/${CLAUDE_SID}.jsonl`, [], { liveFloorMs: 999 });
    expect(advanceFloor).toHaveBeenCalledWith(999);
    expect(observe).not.toHaveBeenCalled();
  });

  it('reportModelFallbackObservation tags the current cliSpawnGeneration', () => {
    const send = vi.fn();
    const fn = loadWorkerFunction<(obs: any, opts?: { seeded?: boolean }) => void>('reportModelFallbackObservation', {
      send,
      log: () => {},
      cliSpawnGeneration: 7,
    });
    fn({ claudeSessionId: CLAUDE_SID, servingModel: 'claude-sonnet-4-6' });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({
      type: 'model_fallback', claudeSessionId: CLAUDE_SID, servingModel: 'claude-sonnet-4-6', cliSpawnGeneration: 7,
    });
  });
});
