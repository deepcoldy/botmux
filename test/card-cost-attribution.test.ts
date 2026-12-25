import { EventEmitter } from 'node:events';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { config } from '../src/config.js';
import * as botRegistry from '../src/bot-registry.js';
import {
  __resetSessionUsageCachesForTest,
  getSessionUsageSnapshot,
  readSessionTokenUsageFile,
} from '../src/core/cost-calculator.js';
import {
  getDaemonReplyCardUsageSnapshot,
  getDaemonSessionUsageSnapshot,
  initWorkerPool,
  __testOnly_setupWorkerHandlers,
} from '../src/core/worker-pool.js';
import * as sessionStore from '../src/services/session-store.js';
import { buildMarkdownCard } from '../src/im/lark/md-card.js';
import { buildTurnReplyCard } from '../src/im/lark/turn-reply-card.js';
import {
  estimateCostUsd,
  estimateRemoteTokensCostUsd,
  resolveCardPricingConfig,
} from '../src/services/model-pricing.js';
import {
  REMOTE_RUNNER_PROTOCOL_VERSION,
  normalizeRemoteRunnerUsageReport,
  withRemoteRunnerModelAttribution,
} from '../src/adapters/backend/remote-runner-protocol.js';
import {
  __testOnly_resetStatuslineCache,
  resolveStatuslineCostOverlay,
  writeStatuslineSnapshot,
} from '../src/services/statusline-snapshot.js';

const savedBotsConfig = process.env.BOTS_CONFIG;
const savedCostDisplay = process.env.BOTMUX_COST_DISPLAY;
let tmpDir: string;
let originalDataDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'botmux-cost-attribution-'));
  originalDataDir = config.session.dataDir;
  config.session.dataDir = tmpDir;
  process.env.BOTS_CONFIG = join(tmpDir, 'bots.json');
  delete process.env.BOTMUX_COST_DISPLAY;
  writeFileSync(process.env.BOTS_CONFIG, JSON.stringify([
    {
      larkAppId: 'app_cost', larkAppSecret: 'test', name: 'cost', cliId: 'claude-code',
      usageDisplay: 'footer', costDisplay: 'usd',
    },
    {
      larkAppId: 'app_remote', larkAppSecret: 'test', name: 'remote', cliId: 'remote-runner',
      usageDisplay: 'footer', costDisplay: 'usd',
    },
  ]));
  botRegistry.__testOnly_resetBotRegistry();
  for (const cfg of botRegistry.loadBotConfigs()) botRegistry.registerBot(cfg);
  __resetSessionUsageCachesForTest();
  __testOnly_resetStatuslineCache();
});

afterEach(() => {
  __resetSessionUsageCachesForTest();
  __testOnly_resetStatuslineCache();
  botRegistry.__testOnly_resetBotRegistry();
  config.session.dataDir = originalDataDir;
  if (savedBotsConfig === undefined) delete process.env.BOTS_CONFIG;
  else process.env.BOTS_CONFIG = savedBotsConfig;
  if (savedCostDisplay === undefined) delete process.env.BOTMUX_COST_DISPLAY;
  else process.env.BOTMUX_COST_DISPLAY = savedCostDisplay;
  rmSync(tmpDir, { recursive: true, force: true });
});

function claudeAssistant(id: string, model: string, inputTokens: number, timestamp?: number): string {
  return JSON.stringify({
    type: 'assistant',
    ...(timestamp !== undefined ? { timestamp: new Date(timestamp).toISOString() } : {}),
    message: {
      id, model,
      usage: {
        input_tokens: inputTokens, output_tokens: 0,
        cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
      },
    },
  });
}

describe('statusline cost freshness', () => {
  it('uses native cost only when the matched frame does not predate transcript usage', () => {
    expect(resolveStatuslineCostOverlay(
      { ts: 100, costUsd: 3 }, 'match', { transcriptObservedAtMs: 101 },
    )).toEqual({ clearTranscriptCost: false });
    expect(resolveStatuslineCostOverlay(
      { ts: 101, costUsd: 3 }, 'match', { transcriptObservedAtMs: 101 },
    )).toEqual({ statuslineCostUsd: 3, clearTranscriptCost: false });
  });

  it('does not freeze a delayed previous-turn statusline into the final reply footer', () => {
    const cwd = realpathSync(mkdtempSync(join(tmpDir, 'final-cwd-')));
    const nativeId = 'native-cost-race';
    const transcriptDir = join(process.env.HOME!, '.claude', 'projects', cwd.replace(/[^A-Za-z0-9-]/g, '-'));
    mkdirSync(transcriptDir, { recursive: true });
    const transcriptPath = join(transcriptDir, `${nativeId}.jsonl`);
    const now = Date.now();
    writeFileSync(transcriptPath, `${claudeAssistant('m1', 'claude-sonnet-4-5', 1_000_000, now - 10_000)}\n`);
    const sessionId = 'botmux-cost-race';
    const query = {
      cliId: 'claude-code' as const, sessionId, cliSessionId: nativeId, cwd,
      fresh: true, pricing: resolveCardPricingConfig(),
    };
    expect(getSessionUsageSnapshot(query).costUsd).toBe(3);
    writeStatuslineSnapshot(tmpDir, sessionId, {
      ts: now - 5_000, claudeSessionId: nativeId, transcriptPath,
      model: 'claude-sonnet-4-5', costUsd: 3,
    });
    __testOnly_resetStatuslineCache();

    const ds: any = {
      larkAppId: 'app_cost',
      session: { sessionId, cliId: 'claude-code', cliSessionId: nativeId, model: 'claude-sonnet-4-5', status: 'active' },
      workingDir: cwd, activeModel: 'claude-sonnet-4-5', workerGeneration: 1,
    };
    appendFileSync(transcriptPath, `${claudeAssistant('m2', 'claude-sonnet-4-5', 1_000_000, now - 1_000)}\n`);
    const rawTurn2 = getSessionUsageSnapshot(query);
    expect(rawTurn2.costUsd).toBe(6);
    // The old $3 content arrives AFTER the new transcript and receives a fresh
    // host write timestamp. Final rendering must still prefer transcript $6.
    writeStatuslineSnapshot(tmpDir, sessionId, {
      ts: now, claudeSessionId: nativeId, transcriptPath,
      model: 'claude-sonnet-4-5', costUsd: 3,
    });
    __testOnly_resetStatuslineCache();
    const finalUsage = getDaemonReplyCardUsageSnapshot(ds, 'claude-code');
    expect(finalUsage.cost).toEqual({ amount: 6, currency: 'usd' });
    const finalCard = buildMarkdownCard('Done.', undefined, undefined, 'en', undefined, 'lexical', finalUsage);

    writeStatuslineSnapshot(tmpDir, sessionId, {
      ts: now + 1_000, claudeSessionId: nativeId, transcriptPath,
      model: 'claude-sonnet-4-5', costUsd: 6,
    });
    __testOnly_resetStatuslineCache();
    const caughtUp = getDaemonReplyCardUsageSnapshot(ds, 'claude-code');
    expect(caughtUp.cost).toEqual({ amount: 6, currency: 'usd' });
    const settled = buildTurnReplyCard({
      key: { larkAppId: 'app_cost', sessionId, turnId: 'turn-2', dispatchAttempt: 0 },
      mode: 'unified', turnId: 'turn-2', sessionId, larkAppId: 'app_cost', chatId: 'oc_test', rootId: 'om_root',
      phase: 'completed', createdAtMs: 1, progress: [], tools: [], finalText: 'Done.', finalCard, usage: caughtUp,
    } as any, { locale: 'en', showProcess: false, showToolResults: false, canStop: false, showLiveUsage: true });
    expect(settled).toContain('$6.00');
    expect(settled).not.toContain('$3.00');
  });
});

describe('mixed-model cumulative cost attribution', () => {
  it('prices Claude transcripts from complete per-model buckets', () => {
    const transcript = join(tmpDir, 'mixed-claude.jsonl');
    writeFileSync(transcript, `${claudeAssistant('m1', 'claude-sonnet-4-5', 1_000_000)}\n`);
    const first = readSessionTokenUsageFile(transcript, 'claude', { fresh: true })!;
    expect(estimateCostUsd(first, resolveCardPricingConfig())).toBe(3);
    appendFileSync(transcript, `${claudeAssistant('m2', 'claude-opus-4-1', 1_000_000)}\n`);
    const usage = readSessionTokenUsageFile(transcript, 'claude', { fresh: true })!;
    expect(usage.models).toEqual([
      { model: 'claude-opus-4-1', inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 },
      { model: 'claude-sonnet-4-5', inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 },
    ]);
    expect(estimateCostUsd(usage, resolveCardPricingConfig())).toBe(18);
  });

  function codexTokenCount(input: number): string {
    return JSON.stringify({
      type: 'event_msg', payload: {
        type: 'token_count', info: {
          total_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: 0 },
          last_token_usage: { input_tokens: input, total_tokens: input },
        },
      },
    });
  }

  function codexModel(model: string): string {
    return JSON.stringify({ type: 'turn_context', payload: { model } });
  }

  it('withholds Codex cost after a second model produces positive cumulative deltas', () => {
    const transcript = join(tmpDir, 'mixed-codex.jsonl');
    writeFileSync(transcript, [
      codexModel('gpt-5'), codexTokenCount(1_000_000),
      codexModel('gpt-5-mini'), codexTokenCount(2_000_000),
    ].join('\n') + '\n');
    const mixed = readSessionTokenUsageFile(transcript, 'codex', { fresh: true })!;
    expect(mixed.model).toBe('gpt-5-mini');
    expect(mixed.modelAttributionIncomplete).toBe(true);
    expect(estimateCostUsd(mixed, resolveCardPricingConfig())).toBeNull();
    appendFileSync(transcript, `${codexTokenCount(3_000_000)}\n`);
    const third = readSessionTokenUsageFile(transcript, 'codex', { fresh: true })!;
    expect(third.inputTokens).toBe(3_000_000);
    expect(third.modelAttributionIncomplete).toBe(true);
    expect(estimateCostUsd(third, resolveCardPricingConfig())).toBeNull();

    const preModelPath = join(tmpDir, 'pre-model-codex.jsonl');
    writeFileSync(preModelPath, [
      codexTokenCount(1_000_000), codexModel('gpt-5-mini'), codexTokenCount(2_000_000),
    ].join('\n') + '\n');
    const preModel = readSessionTokenUsageFile(preModelPath, 'codex', { fresh: true })!;
    expect(preModel.modelAttributionIncomplete).toBe(true);
    expect(estimateCostUsd(preModel, resolveCardPricingConfig())).toBeNull();

    const switchOnlyPath = join(tmpDir, 'switch-only-codex.jsonl');
    writeFileSync(switchOnlyPath, [codexModel('gpt-5'), codexTokenCount(1_000_000), codexModel('gpt-5-mini')].join('\n') + '\n');
    const switchOnly = readSessionTokenUsageFile(switchOnlyPath, 'codex', { fresh: true })!;
    expect(switchOnly.modelAttributionIncomplete).toBe(true);
    expect(estimateCostUsd(switchOnly, resolveCardPricingConfig())).toBeNull();

    const switchBackPath = join(tmpDir, 'switch-back-codex.jsonl');
    writeFileSync(switchBackPath, [
      codexModel('gpt-5'), codexTokenCount(1_000_000), codexModel('gpt-5-mini'), codexModel('gpt-5'),
    ].join('\n') + '\n');
    const switchBack = readSessionTokenUsageFile(switchBackPath, 'codex', { fresh: true })!;
    expect(switchBack.modelAttributionIncomplete).toBeUndefined();
    expect(estimateCostUsd(switchBack, resolveCardPricingConfig())).toBe(1.25);

    const singlePath = join(tmpDir, 'single-codex.jsonl');
    writeFileSync(singlePath, [codexModel('gpt-5'), codexTokenCount(1_000_000), codexTokenCount(2_000_000)].join('\n') + '\n');
    const single = readSessionTokenUsageFile(singlePath, 'codex', { fresh: true })!;
    expect(single.modelAttributionIncomplete).toBeUndefined();
    expect(estimateCostUsd(single, resolveCardPricingConfig())).toBe(2.5);
  });

  it('preserves Codex cost across multi-turn tracked replays when a new turn_context is read before its token_count', () => {
    const transcript = join(tmpDir, 'multi-turn-codex.jsonl');
    const prefix = JSON.stringify({ type: 'session_meta', payload: { id: 'multi-turn' } });
    writeFileSync(transcript, [prefix, codexModel('gpt-5'), codexTokenCount(1_000_000)].join('\n') + '\n');
    const turn1 = readSessionTokenUsageFile(transcript, 'codex', { fresh: true })!;
    expect(turn1.modelAttributionIncomplete).toBeUndefined();
    expect(estimateCostUsd(turn1, resolveCardPricingConfig())).toBe(1.25);

    // Turn 2 starts by writing a new turn_context before any Turn 2 token_count.
    // An intermediate read advances modelSource past the Turn 1 token_count.
    appendFileSync(transcript, `${codexModel('gpt-5')}\n`);
    const turn2Start = readSessionTokenUsageFile(transcript, 'codex', { fresh: true })!;
    expect(turn2Start.modelAttributionIncomplete).toBeUndefined();
    expect(estimateCostUsd(turn2Start, resolveCardPricingConfig())).toBe(1.25);

    // Turn 2 completes: replay must still include Turn 1's governing model line
    // so Turn 1's token_count is not folded with an empty active model.
    appendFileSync(transcript, `${codexTokenCount(2_000_000)}\n`);
    const turn2End = readSessionTokenUsageFile(transcript, 'codex', { fresh: true })!;
    expect(turn2End.model).toBe('gpt-5');
    expect(turn2End.inputTokens).toBe(2_000_000);
    expect(turn2End.modelAttributionIncomplete).toBeUndefined();
    expect(estimateCostUsd(turn2End, resolveCardPricingConfig())).toBe(2.5);

    // Turn 3 verifies attribution stays intact after the replay window advances.
    appendFileSync(transcript, `${codexModel('gpt-5')}\n`);
    expect(readSessionTokenUsageFile(transcript, 'codex', { fresh: true })?.modelAttributionIncomplete).toBeUndefined();
    appendFileSync(transcript, `${codexTokenCount(3_000_000)}\n`);
    const turn3End = readSessionTokenUsageFile(transcript, 'codex', { fresh: true })!;
    expect(turn3End.modelAttributionIncomplete).toBeUndefined();
    expect(estimateCostUsd(turn3End, resolveCardPricingConfig())).toBe(3.75);
  });

  it('keeps Codex mixed-model attribution incomplete across an intermediate zero-delta token_count replay', () => {
    const transcript = join(tmpDir, 'mixed-zero-delta-codex.jsonl');
    const prefix = JSON.stringify({ type: 'session_meta', payload: { id: 'mixed-zero-delta' } });
    writeFileSync(transcript, [
      prefix,
      codexModel('gpt-5'),
      codexTokenCount(1_000_000),
      codexModel('gpt-5-mini'),
      // Duplicate cumulative snapshot (zero delta) emitted after switching model.
      codexTokenCount(1_000_000),
    ].join('\n') + '\n');
    const beforeDelta = readSessionTokenUsageFile(transcript, 'codex', { fresh: true })!;
    expect(beforeDelta.modelAttributionIncomplete).toBe(true);
    expect(estimateCostUsd(beforeDelta, resolveCardPricingConfig())).toBeNull();

    appendFileSync(transcript, `${codexTokenCount(2_000_000)}\n`);
    const afterDelta = readSessionTokenUsageFile(transcript, 'codex', { fresh: true })!;
    expect(afterDelta.model).toBe('gpt-5-mini');
    expect(afterDelta.inputTokens).toBe(2_000_000);
    expect(afterDelta.modelAttributionIncomplete).toBe(true);
    expect(estimateCostUsd(afterDelta, resolveCardPricingConfig())).toBeNull();
  });

  it('recovers Codex cost after switching back to the usage model following a zero-delta replay', () => {
    const transcript = join(tmpDir, 'mixed-switch-back-codex.jsonl');
    const prefix = JSON.stringify({ type: 'session_meta', payload: { id: 'switch-back' } });
    writeFileSync(transcript, [
      prefix,
      codexModel('gpt-5'),
      codexTokenCount(1_000_000),
      codexModel('gpt-5-mini'),
      // Zero-delta duplicate leaves only the finalize-derived mismatch flag.
      codexTokenCount(1_000_000),
    ].join('\n') + '\n');
    expect(readSessionTokenUsageFile(transcript, 'codex', { fresh: true })?.modelAttributionIncomplete).toBe(true);

    // Switch back to the model that prices the cumulative snapshot; the
    // tracked replay re-derives attribution instead of latching the derived flag.
    appendFileSync(transcript, `${codexModel('gpt-5')}\n`);
    const recovered = readSessionTokenUsageFile(transcript, 'codex', { fresh: true })!;
    expect(recovered.model).toBe('gpt-5');
    expect(recovered.modelAttributionIncomplete).toBeUndefined();
    expect(estimateCostUsd(recovered, resolveCardPricingConfig())).toBe(1.25);
  });

  function remoteReport(generation: number, model: string | undefined, input: number) {
    return normalizeRemoteRunnerUsageReport({
      generation, snapshot: { context: null, tokens: { in: input, out: 0 }, ...(model ? { model } : {}) },
    })!;
  }

  it('persists Remote Runner mixed-model attribution and suppresses card cost within the generation', () => {
    const first = remoteReport(1, 'gpt-5', 1_000_000);
    const second = withRemoteRunnerModelAttribution(remoteReport(1, 'gpt-5-mini', 2_000_000), first, 'gpt-5-mini');
    expect(second.snapshot.modelAttributionIncomplete).toBe(true);
    expect(normalizeRemoteRunnerUsageReport(second)?.snapshot.modelAttributionIncomplete).toBe(true);
    const third = withRemoteRunnerModelAttribution(remoteReport(1, 'gpt-5-mini', 3_000_000), second, 'gpt-5-mini');
    expect(third.snapshot.modelAttributionIncomplete).toBe(true);
    expect(estimateRemoteTokensCostUsd(
      third.snapshot.tokens, third.snapshot.model, resolveCardPricingConfig(),
      { modelAttributionIncomplete: third.snapshot.modelAttributionIncomplete },
    )).toBeNull();

    const nextGeneration = withRemoteRunnerModelAttribution(remoteReport(2, 'gpt-5-mini', 3_000_000), third, 'gpt-5-mini');
    expect(nextGeneration.snapshot.modelAttributionIncomplete).toBe(true);
    const resetGeneration = withRemoteRunnerModelAttribution(remoteReport(3, 'gpt-5-mini', 1_000), nextGeneration, 'gpt-5-mini');
    expect(resetGeneration.snapshot.modelAttributionIncomplete).toBeUndefined();

    const modelLessFirst = withRemoteRunnerModelAttribution(remoteReport(1, undefined, 1_000_000), undefined, 'gpt-5');
    expect(modelLessFirst.snapshot.attributionModel).toBe('gpt-5');
    const modelLessSwitch = withRemoteRunnerModelAttribution(
      remoteReport(1, 'gpt-5-mini', 2_000_000), modelLessFirst, 'gpt-5-mini',
    );
    expect(modelLessSwitch.snapshot.modelAttributionIncomplete).toBe(true);
    const knownThenMissing = withRemoteRunnerModelAttribution(
      remoteReport(1, undefined, 1_500_000), first, 'gpt-5',
    );
    expect(knownThenMissing.snapshot.attributionModel).toBe('gpt-5');
    const missingThenSwitched = withRemoteRunnerModelAttribution(
      remoteReport(1, 'gpt-5-mini', 2_000_000), knownThenMissing, 'gpt-5-mini',
    );
    expect(missingThenSwitched.snapshot.modelAttributionIncomplete).toBe(true);

    const ds: any = {
      larkAppId: 'app_remote', activeModel: 'gpt-5-mini',
      session: {
        sessionId: 'remote-cost', cliId: 'remote-runner', status: 'active', backendType: 'remote-runner',
        remoteBackendState: { version: REMOTE_RUNNER_PROTOCOL_VERSION, generation: 1, provider: 'test' },
        remoteRunnerUsage: second,
      },
    };
    const snapshot = getDaemonSessionUsageSnapshot(ds, 'remote-runner');
    expect(snapshot.tokens?.in).toBe(2_000_000);
    expect(snapshot.cost).toBeUndefined();

    ds.session.remoteRunnerUsage = first;
    ds.activeModel = 'gpt-5';
    expect(getDaemonSessionUsageSnapshot(ds, 'remote-runner').cost).toEqual({ amount: 1.25, currency: 'usd' });
  });

  it('tracks a model switch through the real remote_usage worker IPC and fresh SQLite read', () => {
    sessionStore.init('app_remote');
    const session = sessionStore.createSession('oc_remote', 'om_remote', 'remote cost');
    Object.assign(session, {
      larkAppId: 'app_remote', cliId: 'remote-runner', backendType: 'remote-runner', workerGeneration: 1,
      remoteBackendState: { version: REMOTE_RUNNER_PROTOCOL_VERSION, generation: 1, provider: 'test' },
    });
    sessionStore.updateSession(session);
    const worker = Object.assign(new EventEmitter(), {
      killed: false, pid: 1234, send: () => {}, kill: () => {},
      stdout: new EventEmitter(), stderr: new EventEmitter(),
    });
    const ds: any = {
      session, worker, workerGeneration: 1, larkAppId: 'app_remote', chatId: session.chatId,
      workingDir: tmpDir, activeModel: 'gpt-5', workerReady: true,
    };
    initWorkerPool({
      sessionReply: async () => 'om_reply', getSessionWorkingDir: () => tmpDir,
      getActiveCount: () => 1, closeSession: () => {},
    } as any);
    __testOnly_setupWorkerHandlers(ds, worker, undefined, 1);
    ds.activeModel = 'gpt-5';

    worker.emit('message', { type: 'remote_usage', usage: remoteReport(1, undefined, 1_000_000) });
    expect(ds.session.remoteRunnerUsage.snapshot.modelAttributionIncomplete).toBeUndefined();
    expect(ds.session.remoteRunnerUsage.snapshot.attributionModel).toBe('gpt-5');
    ds.activeModel = 'gpt-5-mini';
    worker.emit('message', { type: 'remote_usage', usage: remoteReport(1, 'gpt-5-mini', 2_000_000) });
    expect(ds.session.remoteRunnerUsage.snapshot.modelAttributionIncomplete).toBe(true);
    expect(sessionStore.getSessionFresh(session.sessionId)?.remoteRunnerUsage?.snapshot.modelAttributionIncomplete).toBe(true);
    expect(getDaemonSessionUsageSnapshot(ds, 'remote-runner').cost).toBeUndefined();

    worker.emit('message', {
      type: 'remote_backend_state',
      state: { version: REMOTE_RUNNER_PROTOCOL_VERSION, generation: 2, provider: 'test' },
    });
    // Old usage stays available as evidence but fails the display generation fence.
    expect(ds.session.remoteRunnerUsage.generation).toBe(1);
    expect(getDaemonSessionUsageSnapshot(ds, 'remote-runner').tokens).toBeNull();
    worker.emit('message', { type: 'remote_usage', usage: remoteReport(2, 'gpt-5-mini', 3_000_000) });
    expect(ds.session.remoteRunnerUsage.snapshot.modelAttributionIncomplete).toBe(true);
    expect(sessionStore.getSessionFresh(session.sessionId)?.remoteRunnerUsage?.snapshot.modelAttributionIncomplete).toBe(true);
    expect(getDaemonSessionUsageSnapshot(ds, 'remote-runner').cost).toBeUndefined();
  });
});
