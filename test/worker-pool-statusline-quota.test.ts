/**
 * getDaemonSessionUsageSnapshot 是回复卡页脚 / 流式卡用量行 / IPC `/usage` 三个读取点的
 * 唯一汇合处：Claude Code / Antigravity statusline 快照（ctx / 5h / 7d）只在这里合并一次。
 * 无快照 / 陈旧 / 其它 CLI ⇒ 原样返回 transcript 快照（同一对象，不带 quota key），
 * 保证卡片与无 statusline 时逐字节相同。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../src/config.js';
import * as costCalculator from '../src/core/cost-calculator.js';
import * as botRegistry from '../src/bot-registry.js';
import * as sessionStore from '../src/services/session-store.js';
import { __testOnly_cardFooterExtensionCache } from '../src/services/card-footer-extension.js';
import {
  __testOnly_resetRestartCoordinator,
  __testOnly_sessionAgentConfig,
  getDaemonSessionUsageSnapshot,
  latestModelForRespawn,
  requestSessionRestart,
} from '../src/core/worker-pool.js';
import {
  __testOnly_resetStatuslineCache,
  statuslineFilePath,
  STATUSLINE_STALE_MS,
  writeStatuslineSnapshot,
} from '../src/services/statusline-snapshot.js';
import { normalizeClaudeModelId } from '../src/services/claude-transcript.js';
import { loadWorkerPoolMessageHandlers } from './helpers/worker-pool-message-harness.js';

let dataDir: string;
let prevDataDir: string;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'botmux-wp-statusline-'));
  prevDataDir = config.session.dataDir;
  config.session.dataDir = dataDir;
  __testOnly_resetStatuslineCache();
});
afterEach(() => {
  __testOnly_resetRestartCoordinator();
  config.session.dataDir = prevDataDir;
  rmSync(dataDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

// 不带 larkAppId：pricing 解析短路为 undefined，且 cliId 由显式参数给出，不触碰 bot registry。
const ds = (sessionId: string) => ({ session: { sessionId }, workingDir: '/repo' }) as any;

describe('getDaemonSessionUsageSnapshot × Claude statusline quota', () => {
  it('merges the on-disk statusline snapshot for claude-code (rounded percentages)', () => {
    const base = { context: { usedTokens: 12_345 }, tokens: { in: 1, out: 2 } };
    vi.spyOn(costCalculator, 'getSessionUsageSnapshot').mockReturnValue(base as any);
    writeStatuslineSnapshot(dataDir, 's1', { ts: Date.now(), contextPercent: 23.4, fiveHourPercent: 18, sevenDayPercent: 5.4 });
    expect(getDaemonSessionUsageSnapshot(ds('s1'), 'claude-code')).toEqual({
      ...base,
      quota: { contextPercent: 23, fiveHourPercent: 18, sevenDayPercent: 5 },
    });
  });

  it('returns the transcript snapshot untouched (same object, no quota key) when no snapshot exists', () => {
    const base = { context: { usedTokens: 12_345 }, tokens: null };
    vi.spyOn(costCalculator, 'getSessionUsageSnapshot').mockReturnValue(base as any);
    const out = getDaemonSessionUsageSnapshot(ds('s2'), 'claude-code');
    expect(out).toBe(base);
    expect('quota' in out).toBe(false);
  });

  it('merges the on-disk statusline snapshot for antigravity (including resumed snapshots without contextPercent)', () => {
    const base = { context: { usedTokens: 230_000, windowTokens: 1_000_000, percentUsed: 23 }, tokens: { in: 300_000, out: 12_000 } };
    vi.spyOn(costCalculator, 'getSessionUsageSnapshot').mockReturnValue(base as any);
    writeStatuslineSnapshot(dataDir, 's-agy', { ts: Date.now(), fiveHourPercent: 20.9, sevenDayPercent: 6.7 });
    expect(getDaemonSessionUsageSnapshot(ds('s-agy'), 'antigravity')).toEqual({
      ...base,
      quota: { fiveHourPercent: 21, sevenDayPercent: 7 },
    });
  });

  it('ignores the snapshot for other CLIs even when a file exists', () => {
    const base = { context: null, tokens: { in: 1, out: 2 } };
    vi.spyOn(costCalculator, 'getSessionUsageSnapshot').mockReturnValue(base as any);
    writeStatuslineSnapshot(dataDir, 's3', { ts: Date.now(), fiveHourPercent: 18 });
    expect(getDaemonSessionUsageSnapshot(ds('s3'), 'codex' as any)).toBe(base);
  });

  it('drops a stale snapshot (older than STATUSLINE_STALE_MS) → no quota key', () => {
    const base = { context: { usedTokens: 1 }, tokens: null };
    vi.spyOn(costCalculator, 'getSessionUsageSnapshot').mockReturnValue(base as any);
    writeStatuslineSnapshot(dataDir, 's4', { ts: Date.now() - STATUSLINE_STALE_MS - 1, contextPercent: 50 });
    expect(getDaemonSessionUsageSnapshot(ds('s4'), 'claude-code')).toBe(base);
  });

  it('matches Antigravity slug launch models with statusLine display names and rejects cross-family or cross-variant stale snapshots', () => {
    const base = { context: { usedTokens: 10 }, tokens: { in: 1, out: 2 } };
    vi.spyOn(costCalculator, 'getSessionUsageSnapshot').mockReturnValue(base as any);
    const now = Date.now();

    // Matching slug ↔ display name (Neon & Orchestrator Argon)
    writeStatuslineSnapshot(dataDir, 's-agy-neon', {
      ts: now, model: 'Gemini 4 Neon (XHigh)', fiveHourPercent: 21, sevenDayPercent: 7,
    });
    expect(getDaemonSessionUsageSnapshot({
      session: { sessionId: 's-agy-neon', model: 'gemini-4-neon-xhigh' }, workingDir: '/repo',
    } as any, 'antigravity')).toEqual({ ...base, quota: { fiveHourPercent: 21, sevenDayPercent: 7 } });

    writeStatuslineSnapshot(dataDir, 's-agy-orch', {
      ts: now, model: 'Orchestrator (Argon)', fiveHourPercent: 21, sevenDayPercent: 45,
    });
    expect(getDaemonSessionUsageSnapshot({
      session: { sessionId: 's-agy-orch', model: 'gemini-pro-orchestrator-g1-pro' }, workingDir: '/repo',
    } as any, 'antigravity')).toEqual({ ...base, quota: { fiveHourPercent: 21, sevenDayPercent: 45 } });

    // agy >= 1.6 writes slug `gemini-4-neon-high` in statusline while conv.db f21 observes `Gemini Neon (High)`
    // (omitting the numeric generation token), and `gemini-pro-orchestrator` alongside `Orchestrator (Carbon)`
    writeStatuslineSnapshot(dataDir, 's-agy-neon-v16', {
      ts: now, model: 'gemini-4-neon-high', contextPercent: 89, fiveHourPercent: 11, sevenDayPercent: 19,
    });
    expect(getDaemonSessionUsageSnapshot({
      session: { sessionId: 's-agy-neon-v16', model: 'gemini-4-neon-high' },
      activeModel: 'Gemini Neon (High)',
      workingDir: '/repo',
    } as any, 'antigravity')).toEqual({
      ...base,
      quota: { contextPercent: 89, fiveHourPercent: 11, sevenDayPercent: 19 },
    });

    writeStatuslineSnapshot(dataDir, 's-agy-orch-carbon', {
      ts: now, model: 'gemini-pro-orchestrator', fiveHourPercent: 12, sevenDayPercent: 24,
    });
    expect(getDaemonSessionUsageSnapshot({
      session: { sessionId: 's-agy-orch-carbon', model: 'gemini-pro-orchestrator' },
      activeModel: 'Orchestrator (Carbon)',
      workingDir: '/repo',
    } as any, 'antigravity')).toEqual({
      ...base,
      quota: { fiveHourPercent: 12, sevenDayPercent: 24 },
    });

    // Legacy f21 display name `Gemini Orchestrator` (pre-Carbon alias) must still
    // accept the bare orchestrator slug snapshot instead of dropping the whole frame.
    writeStatuslineSnapshot(dataDir, 's-agy-orch-legacy', {
      ts: now, model: 'gemini-pro-orchestrator', contextPercent: 41, fiveHourPercent: 12, sevenDayPercent: 24,
    });
    expect(getDaemonSessionUsageSnapshot({
      session: { sessionId: 's-agy-orch-legacy', model: 'gemini-pro-orchestrator' },
      activeModel: 'Gemini Orchestrator',
      workingDir: '/repo',
    } as any, 'antigravity')).toEqual({
      ...base,
      quota: { contextPercent: 41, fiveHourPercent: 12, sevenDayPercent: 24 },
    });

    // The legacy alias must not accept a variant-specific (Neon) snapshot.
    writeStatuslineSnapshot(dataDir, 's-agy-orch-legacy-neon', {
      ts: now, model: 'gemini-pro-orchestrator-neon', fiveHourPercent: 9, sevenDayPercent: 9,
    });
    expect(getDaemonSessionUsageSnapshot({
      session: { sessionId: 's-agy-orch-legacy-neon', model: 'gemini-pro-orchestrator-neon' },
      activeModel: 'Gemini Orchestrator',
      workingDir: '/repo',
    } as any, 'antigravity')).toBe(base);

    // Cross-family switch (Claude 3P snapshot left on disk after switching to Gemini Neon) → rejected
    writeStatuslineSnapshot(dataDir, 's-agy-3p-stale', {
      ts: now, model: 'Claude Opus 5.5 (High)', fiveHourPercent: 60, sevenDayPercent: 15,
    });
    expect(getDaemonSessionUsageSnapshot({
      session: { sessionId: 's-agy-3p-stale', model: 'gemini-4-neon-xhigh' }, workingDir: '/repo',
    } as any, 'antigravity')).toBe(base);

    // Cross-variant Gemini switch (Argon WTU weekly snapshot left after switching to Neon) → rejected
    writeStatuslineSnapshot(dataDir, 's-agy-argon-stale', {
      ts: now, model: 'Gemini 4 Argon (High)', fiveHourPercent: 21, sevenDayPercent: 45,
    });
    expect(getDaemonSessionUsageSnapshot({
      session: { sessionId: 's-agy-argon-stale', model: 'gemini-4-neon-xhigh' }, workingDir: '/repo',
    } as any, 'antigravity')).toBe(base);
  });

  it('rejects snapshots written before statuslineNotBeforeMs and ignores stale pre-restart activeModel once invalidated', () => {
    const base = { context: { usedTokens: 10 }, tokens: null };
    vi.spyOn(costCalculator, 'getSessionUsageSnapshot').mockReturnValue(base as any);
    const now = Date.now();

    // Even without a configured model, launch-generation notBefore blocks pre-restart snapshots
    writeStatuslineSnapshot(dataDir, 's-gen', { ts: now - 5_000, fiveHourPercent: 80, sevenDayPercent: 40 });
    expect(getDaemonSessionUsageSnapshot({
      session: { sessionId: 's-gen' }, statuslineNotBeforeMs: now - 1_000, workingDir: '/repo',
    } as any, 'antigravity')).toBe(base);

    // After restart invalidation, a stale pre-restart activeModel (e.g. from prior model_fallback)
    // does not falsely reject a fresh snapshot matching the new launch model
    writeStatuslineSnapshot(dataDir, 's-fallback-restart', {
      ts: now, model: 'claude-opus-5[1m]', fiveHourPercent: 12, sevenDayPercent: 4,
    });
    expect(getDaemonSessionUsageSnapshot({
      session: { sessionId: 's-fallback-restart', model: 'opus' },
      activeModel: 'claude-sonnet-5',
      statuslineActiveModelStale: true,
      statuslineNotBeforeMs: now - 100,
      workingDir: '/repo',
    } as any, 'claude-code')).toEqual({ ...base, quota: { fiveHourPercent: 12, sevenDayPercent: 4 } });

    // Without invalidation (fresh activeModel from live fallback), an older family's snapshot is rejected
    writeStatuslineSnapshot(dataDir, 's-fallback-live', {
      ts: now, model: 'claude-fable-5', fiveHourPercent: 90, sevenDayPercent: 50,
    });
    expect(getDaemonSessionUsageSnapshot({
      session: { sessionId: 's-fallback-live', model: 'claude-fable-5' },
      activeModel: 'claude-sonnet-5',
      workingDir: '/repo',
    } as any, 'claude-code')).toBe(base);
  });

  it('records a changed launch model without prematurely clearing statusline, then commits stale state on fresh attestation', () => {
    const base = { context: { usedTokens: 10 }, tokens: null };
    vi.spyOn(costCalculator, 'getSessionUsageSnapshot').mockReturnValue(base as any);
    vi.spyOn(sessionStore, 'updateSession').mockImplementation(() => {});
    const now = Date.now();

    // Unchanged launch model preserves the existing snapshot file.
    writeStatuslineSnapshot(dataDir, 's-same', {
      ts: now, model: 'Gemini 4 Neon (XHigh)', fiveHourPercent: 20, sevenDayPercent: 8,
    });
    vi.spyOn(botRegistry, 'getBot').mockReturnValue({
      config: { cliId: 'antigravity', name: 'agy', model: 'gemini-4-neon-xhigh' },
    } as any);
    const sameDs = {
      larkAppId: 'cli_agy',
      session: { sessionId: 's-same', cliId: 'antigravity', model: 'gemini-4-neon-xhigh' },
      workingDir: '/repo',
    } as any;
    expect(latestModelForRespawn(sameDs)).toBe('gemini-4-neon-xhigh');
    expect(existsSync(statuslineFilePath(dataDir, 's-same'))).toBe(true);
    expect(sameDs.statuslineNotBeforeMs).toBeUndefined();

    // A model edit is recorded immediately, but the old snapshot remains until
    // the worker proves whether this is a fresh spawn or a warm reattach.
    writeStatuslineSnapshot(dataDir, 's-switch', {
      ts: now - 1000, model: 'Claude Opus 5.5 (High)', launchGen: 'gen-old', fiveHourPercent: 60, sevenDayPercent: 15,
    });
    const switchDs: any = {
      larkAppId: 'cli_agy',
      activeModel: 'Claude Opus 5.5 (High)',
      session: { sessionId: 's-switch', cliId: 'antigravity', model: 'claude-opus-5-5-high' },
      workingDir: '/repo',
    };
    expect(latestModelForRespawn(switchDs)).toBe('gemini-4-neon-xhigh');
    expect(switchDs.session.model).toBe('gemini-4-neon-xhigh');
    expect(existsSync(statuslineFilePath(dataDir, 's-switch'))).toBe(true);
    expect(switchDs.statuslineActiveModelStale).toBeUndefined();

    const worker = {} as any;
    switchDs.worker = worker;
    switchDs.workerGeneration = 2;
    switchDs.session.workerGeneration = 2;
    switchDs.statuslineLaunchFenceRollback = {
      launchGen: 'gen-old', notBeforeMs: now - 1_000,
      activeModelStale: false, activeModelFromSeed: false,
    };
    const onAttestation = loadWorkerPoolMessageHandlers(['local_process_attestation'], {
      ds: switchDs, worker, workerGeneration: 2, effectiveCliId: 'antigravity', scheduleActiveRuntimePatch: () => {},
    });
    onAttestation({
      type: 'local_process_attestation', backendType: 'tmux', credentialIsolated: false,
      cliSpawnGeneration: 1, statuslineLaunchGen: 'gen-new',
    });
    expect(switchDs.statuslineLaunchGen).toBe('gen-new');
    expect(switchDs.statuslineActiveModelStale).toBe(true);
    expect(switchDs.statuslineLaunchFenceRollback).toBeUndefined();
    expect(getDaemonSessionUsageSnapshot(switchDs, 'antigravity')).toBe(base);
  });

  it('ignores pre-restart seeded active_runtime / model_fallback until a live post-spawn turn updates activeModel', () => {
    const base = { context: { usedTokens: 10 }, tokens: null };
    vi.spyOn(costCalculator, 'getSessionUsageSnapshot').mockReturnValue(base as any);
    const now = Date.now();
    const worker = {} as any;

    // Antigravity: switched Claude Opus → Gemini Neon; resumed conv.db seeds old Claude Opus with seeded: true
    const agyDs: any = {
      worker,
      workerGeneration: 2,
      activeModel: 'Claude Opus 5.5 (High)',
      statuslineActiveModelStale: true,
      statuslineNotBeforeMs: now - 100,
      session: { sessionId: 's-seed-agy', cliId: 'antigravity', model: 'gemini-4-neon-xhigh', workerGeneration: 2 },
      workingDir: '/repo',
    };
    const agyHandler = loadWorkerPoolMessageHandlers(['active_runtime'], {
      ds: agyDs, worker, workerGeneration: 2, effectiveCliId: 'antigravity',
      scheduleActiveRuntimePatch: () => {}, sessionStore: { updateSession: () => {} },
    });
    agyHandler({ type: 'active_runtime', model: 'Claude Opus 5.5 (High)', reasoningEffort: null, seeded: true });
    expect(agyDs.statuslineActiveModelStale).toBe(true);
    expect(agyDs.activeModelFromSeed).toBe(true);

    writeStatuslineSnapshot(dataDir, 's-seed-agy', {
      ts: now, model: 'Gemini 4 Neon (XHigh)', fiveHourPercent: 21, sevenDayPercent: 7,
    });
    expect(getDaemonSessionUsageSnapshot(agyDs, 'antigravity')).toEqual({
      ...base, quota: { fiveHourPercent: 21, sevenDayPercent: 7 },
    });

    // Late write from old model must still be rejected while seeded
    writeStatuslineSnapshot(dataDir, 's-seed-agy', {
      ts: now + 10, model: 'Claude Opus 5.5 (High)', fiveHourPercent: 60, sevenDayPercent: 15,
    });
    expect(getDaemonSessionUsageSnapshot(agyDs, 'antigravity')).toBe(base);

    // Once a real post-spawn turn updates active_runtime (no seeded flag), live model takes precedence
    agyHandler({ type: 'active_runtime', model: 'Claude Opus 5.5 (High)', reasoningEffort: null });
    expect(agyDs.statuslineActiveModelStale).toBe(false);
    expect(agyDs.activeModelFromSeed).toBe(false);
    expect(getDaemonSessionUsageSnapshot(agyDs, 'antigravity')).toEqual({
      ...base, quota: { fiveHourPercent: 60, sevenDayPercent: 15 },
    });

    // A later historical seed must not downgrade the established live model.
    agyHandler({ type: 'active_runtime', model: 'Gemini 4 Neon (XHigh)', reasoningEffort: null, seeded: true });
    expect(agyDs.activeModel).toBe('Claude Opus 5.5 (High)');
    expect(agyDs.activeModelFromSeed).toBe(false);

    // Claude Code: worker refork after switch to opus; transcript seed reports pre-switch sonnet with seeded: true
    const claudeDs: any = {
      worker,
      workerGeneration: 3,
      statuslineActiveModelStale: true,
      session: { sessionId: 's-seed-claude', cliId: 'claude-code', model: 'opus', workerGeneration: 3 },
      workingDir: '/repo',
    };
    const claudeHandler = loadWorkerPoolMessageHandlers(['model_fallback'], {
      ds: claudeDs, worker, workerGeneration: 3, effectiveCliId: 'claude-code',
      mergeModelFallbackObservation: () => ({ changed: false, next: undefined }),
      normalizeClaudeModelId,
      persistStreamCardState: () => {},
      scheduleActiveRuntimePatch: () => {},
    });
    claudeHandler({ type: 'model_fallback', claudeSessionId: 'native-1', servingModel: 'claude-sonnet-5', seeded: true });
    expect(claudeDs.activeModelFromSeed).toBe(true);
    writeStatuslineSnapshot(dataDir, 's-seed-claude', {
      ts: now, model: 'claude-opus-5[1m]', fiveHourPercent: 12, sevenDayPercent: 4,
    });
    expect(getDaemonSessionUsageSnapshot(claudeDs, 'claude-code')).toEqual({
      ...base, quota: { fiveHourPercent: 12, sevenDayPercent: 4 },
    });
  });

  it('a late seeded model_fallback after a live model is established never displaces the live model', () => {
    const base = { context: { usedTokens: 10 }, tokens: null };
    vi.spyOn(costCalculator, 'getSessionUsageSnapshot').mockReturnValue(base as any);
    const now = Date.now();
    const worker = {} as any;
    // A real live turn already established opus as the running model.
    const liveDs: any = {
      worker,
      workerGeneration: 5,
      activeModel: 'claude-opus-5',
      activeModelFromSeed: false,
      statuslineActiveModelStale: false,
      session: { sessionId: 's-live-seed-fb', cliId: 'claude-code', model: 'opus', workerGeneration: 5 },
      workingDir: '/repo',
    };
    const handler = loadWorkerPoolMessageHandlers(['model_fallback'], {
      ds: liveDs, worker, workerGeneration: 5, effectiveCliId: 'claude-code',
      mergeModelFallbackObservation: () => ({ changed: false, next: undefined }),
      normalizeClaudeModelId,
      persistStreamCardState: () => {},
      scheduleActiveRuntimePatch: () => {},
    });
    // Transcript rotation re-seeds the new file's historical sonnet (seeded: true).
    handler({ type: 'model_fallback', claudeSessionId: 'native-2', servingModel: 'claude-sonnet-5', seeded: true });
    expect(liveDs.activeModel).toBe('claude-opus-5');
    expect(liveDs.activeModelFromSeed).toBe(false);
    // The live opus snapshot stays readable; the historical sonnet identity must not win.
    writeStatuslineSnapshot(dataDir, 's-live-seed-fb', {
      ts: now, model: 'claude-opus-5[1m]', fiveHourPercent: 12, sevenDayPercent: 4,
    });
    expect(getDaemonSessionUsageSnapshot(liveDs, 'claude-code')).toEqual({
      ...base, quota: { fiveHourPercent: 12, sevenDayPercent: 4 },
    });
  });

  it('clears stale ds.initConfig.model when bot model is cleared and honors ds.spawnModelOverride precedence', () => {
    const base = { context: { usedTokens: 10 }, tokens: null };
    vi.spyOn(costCalculator, 'getSessionUsageSnapshot').mockReturnValue(base as any);
    vi.spyOn(sessionStore, 'updateSession').mockImplementation(() => {});
    const now = Date.now();

    // Clearing bot model to undefined must clear ds.initConfig.model so default-model snapshots are accepted
    vi.spyOn(botRegistry, 'getBot').mockReturnValue({
      config: { cliId: 'antigravity', name: 'agy', model: undefined },
    } as any);
    const clearedDs: any = {
      larkAppId: 'cli_agy',
      initConfig: { model: 'claude-opus-5-5-high' },
      session: { sessionId: 's-cleared', cliId: 'antigravity', model: 'claude-opus-5-5-high' },
      workingDir: '/repo',
    };
    expect(latestModelForRespawn(clearedDs)).toBeNull();
    expect(clearedDs.session.model).toBeUndefined();
    expect(clearedDs.initConfig.model).toBeUndefined();
    writeStatuslineSnapshot(dataDir, 's-cleared', {
      ts: now + 50, model: 'Gemini 4 Neon (XHigh)', fiveHourPercent: 21, sevenDayPercent: 7,
    });
    expect(getDaemonSessionUsageSnapshot(clearedDs, 'antigravity')).toEqual({
      ...base, quota: { fiveHourPercent: 21, sevenDayPercent: 7 },
    });

    // One-shot ds.spawnModelOverride outranks ds.session.model at the merge
    // point without mutating the recorded model or prematurely deleting the file.
    writeStatuslineSnapshot(dataDir, 's-override', {
      ts: now - 1000, model: 'Gemini 4 Neon (XHigh)', fiveHourPercent: 21, sevenDayPercent: 7,
    });
    const overrideDs: any = {
      larkAppId: 'cli_agy',
      spawnModelOverride: 'claude-opus-5-5-high',
      session: { sessionId: 's-override', cliId: 'antigravity', model: 'gemini-4-neon-xhigh' },
      workingDir: '/repo',
    };
    const agentCfg = __testOnly_sessionAgentConfig(overrideDs, { cliId: 'antigravity', model: 'gemini-4-neon-xhigh' });
    expect(agentCfg.model).toBe('claude-opus-5-5-high');
    expect(overrideDs.session.model).toBe('gemini-4-neon-xhigh');
    expect(existsSync(statuslineFilePath(dataDir, 's-override'))).toBe(true);

    writeStatuslineSnapshot(dataDir, 's-override', {
      ts: now + 50, model: 'Gemini 4 Neon (XHigh)', fiveHourPercent: 21, sevenDayPercent: 7,
    });
    expect(getDaemonSessionUsageSnapshot(overrideDs, 'antigravity')).toBe(base);

    writeStatuslineSnapshot(dataDir, 's-override', {
      ts: now + 60, model: 'Claude Opus 5.5 (High)', fiveHourPercent: 60, sevenDayPercent: 15,
    });
    expect(getDaemonSessionUsageSnapshot(overrideDs, 'antigravity')).toEqual({
      ...base, quota: { fiveHourPercent: 60, sevenDayPercent: 15 },
    });
  });

  it('preserves live pane model and snapshot on reattachLiveBackend even after bot config model edit', () => {
    const base = { context: { usedTokens: 10 }, tokens: null };
    vi.spyOn(costCalculator, 'getSessionUsageSnapshot').mockReturnValue(base as any);
    vi.spyOn(sessionStore, 'updateSession').mockImplementation(() => {});
    const now = Date.now();

    writeStatuslineSnapshot(dataDir, 's-reattach', {
      ts: now, model: 'Claude Opus 5.5 (High)', fiveHourPercent: 60, sevenDayPercent: 15,
    });
    vi.spyOn(botRegistry, 'getBot').mockReturnValue({
      config: { cliId: 'antigravity', name: 'agy', model: 'gemini-4-neon-xhigh' },
    } as any);
    const dsReattach: any = {
      larkAppId: 'cli_agy',
      session: { sessionId: 's-reattach', cliId: 'antigravity', model: 'claude-opus-5-5-high' },
      workingDir: '/repo',
    };
    __testOnly_sessionAgentConfig(
      dsReattach,
      { cliId: 'antigravity', model: 'gemini-4-neon-xhigh' },
      { allowTraexCatalogEmptyReattach: true, reattachLiveBackend: true },
    );
    expect(dsReattach.session.model).toBe('claude-opus-5-5-high');
    expect(existsSync(statuslineFilePath(dataDir, 's-reattach'))).toBe(true);
    expect(getDaemonSessionUsageSnapshot(dsReattach, 'antigravity')).toEqual({
      ...base, quota: { fiveHourPercent: 60, sevenDayPercent: 15 },
    });
  });

  it('restores the last attested fence on warm reattach and trusts only the surviving pane seed', () => {
    const base = { context: { usedTokens: 10 }, tokens: null };
    vi.spyOn(costCalculator, 'getSessionUsageSnapshot').mockReturnValue(base as any);
    vi.spyOn(sessionStore, 'updateSession').mockImplementation(() => {});
    vi.spyOn(botRegistry, 'getBot').mockReturnValue({
      config: { cliId: 'antigravity', name: 'agy', model: 'gemini-4-neon-xhigh' },
    } as any);
    const now = Date.now();
    writeStatuslineSnapshot(dataDir, 's-warm-reattach', {
      ts: now, model: 'Claude Opus 5.5 (High)', launchGen: 'gen-old', fiveHourPercent: 60, sevenDayPercent: 15,
    });
    const worker = {} as any;
    const ds: any = {
      larkAppId: 'cli_agy', worker, workerGeneration: 4,
      session: { sessionId: 's-warm-reattach', cliId: 'antigravity', model: 'claude-opus-5-5-high', workerGeneration: 4 },
      workingDir: '/repo',
    };

    // An ordinary fork resolves the edited model before the worker discovers
    // that the old pane is alive; it must not delete the old snapshot.
    __testOnly_sessionAgentConfig(ds, { cliId: 'antigravity', model: 'gemini-4-neon-xhigh' });
    expect(ds.session.model).toBe('gemini-4-neon-xhigh');
    expect(existsSync(statuslineFilePath(dataDir, 's-warm-reattach'))).toBe(true);
    ds.statuslineLaunchFenceRollback = {
      launchGen: 'gen-old', notBeforeMs: now - 1_000,
      activeModelStale: false, activeModelFromSeed: false,
    };
    ds.statuslineLaunchGen = 'gen-new-speculative';
    ds.statuslineNotBeforeMs = now + 1_000;

    const onAttestation = loadWorkerPoolMessageHandlers(['local_process_attestation'], {
      ds, worker, workerGeneration: 4, effectiveCliId: 'antigravity', scheduleActiveRuntimePatch: () => {},
    });
    onAttestation({
      type: 'local_process_attestation', backendType: 'tmux', credentialIsolated: false,
      cliSpawnGeneration: 1, statuslineReattach: true,
    });
    expect(ds.statuslineLaunchGen).toBe('gen-old');
    expect(ds.statuslineNotBeforeMs).toBe(now - 1_000);
    expect(ds.statuslineActiveModelStale).toBe(false);
    expect(ds.statuslineLaunchFenceRollback).toBeUndefined();

    const onRuntime = loadWorkerPoolMessageHandlers(['active_runtime'], {
      ds, worker, workerGeneration: 4, effectiveCliId: 'antigravity',
      scheduleActiveRuntimePatch: () => {}, sessionStore: { updateSession: () => {} },
    });
    onRuntime({ type: 'active_runtime', model: 'Claude Opus 5.5 (High)', reasoningEffort: null, seeded: true });
    expect(ds.activeModelFromSeed).toBe(false);
    expect(getDaemonSessionUsageSnapshot(ds, 'antigravity')).toEqual({
      ...base, quota: { fiveHourPercent: 60, sevenDayPercent: 15 },
    });

    // Reattach restores the surviving pane's generation, not a license for an
    // even older dying process to publish a final frame.
    writeStatuslineSnapshot(dataDir, 's-warm-reattach', {
      ts: now + 100, model: 'Claude Opus 5.5 (High)', launchGen: 'gen-dying-prior', fiveHourPercent: 77,
    });
    expect(getDaemonSessionUsageSnapshot(ds, 'antigravity')).toBe(base);
  });

  it('requestSessionRestart rolls back on failed IPC send, fences dying CLI via statuslineLaunchGen on success, and marks activeModel stale on in-worker respawn', () => {
    const base = { context: { usedTokens: 10 }, tokens: null };
    vi.spyOn(costCalculator, 'getSessionUsageSnapshot').mockReturnValue(base as any);
    vi.spyOn(sessionStore, 'updateSession').mockImplementation(() => {});
    vi.spyOn(botRegistry, 'getBot').mockReturnValue({
      config: { cliId: 'antigravity', name: 'agy', model: 'gemini-4-neon-xhigh' },
    } as any);
    const now = Date.now();

    // 1. Failed IPC send must not mutate session.model, initConfig.model, or delete the live CLI's snapshot
    writeStatuslineSnapshot(dataDir, 's-fail-ipc', {
      ts: now, model: 'Claude Opus 5.5 (High)', fiveHourPercent: 60, sevenDayPercent: 15,
    });
    const failingDs: any = {
      larkAppId: 'cli_agy',
      worker: { killed: false, send: () => { throw new Error('ERR_IPC_CHANNEL_CLOSED'); } },
      initConfig: { model: 'claude-opus-5-5-high' },
      session: { sessionId: 's-fail-ipc', cliId: 'antigravity', model: 'claude-opus-5-5-high' },
      workingDir: '/repo',
    };
    const failed = requestSessionRestart(failingDs, { source: 'slash', notify: async () => {} });
    expect(failed?.startFailure).toBeDefined();
    expect(failingDs.session.model).toBe('claude-opus-5-5-high');
    expect(failingDs.initConfig.model).toBe('claude-opus-5-5-high');
    expect(failingDs.statuslineNotBeforeMs).toBeUndefined();
    expect(existsSync(statuslineFilePath(dataDir, 's-fail-ipc'))).toBe(true);
    expect(getDaemonSessionUsageSnapshot(failingDs, 'antigravity')).toEqual({
      ...base, quota: { fiveHourPercent: 60, sevenDayPercent: 15 },
    });

    // 2. Successful restart IPC sends statuslineLaunchGen and rejects post-T0 late write from old CLI gen
    const sent: any[] = [];
    const okWorker = { killed: false, send: (m: any) => { sent.push(m); return true; } };
    writeStatuslineSnapshot(dataDir, 's-ok-ipc', {
      ts: now - 100, model: 'Claude Opus 5.5 (High)', launchGen: 'gen-old', fiveHourPercent: 60, sevenDayPercent: 15,
    });
    const okDs: any = {
      larkAppId: 'cli_agy',
      worker: okWorker,
      workerGeneration: 1,
      initConfig: { model: 'claude-opus-5-5-high' },
      session: { sessionId: 's-ok-ipc', cliId: 'antigravity', model: 'claude-opus-5-5-high', workerGeneration: 1 },
      workingDir: '/repo',
    };
    const ok = requestSessionRestart(okDs, { source: 'slash', notify: async () => {} });
    expect(ok?.startFailure).toBeUndefined();
    expect(sent).toHaveLength(1);
    const nextGen = sent[0].statuslineLaunchGen as string;
    expect(typeof nextGen).toBe('string');
    expect(okDs.statuslineLaunchGen).toBe(nextGen);
    expect(okDs.session.model).toBe('gemini-4-neon-xhigh');
    expect(okDs.initConfig.model).toBe('gemini-4-neon-xhigh');
    // The speculative generation fence is immediate, but snapshot deletion and
    // activeModel invalidation wait for an actual fresh-spawn attestation.
    expect(existsSync(statuslineFilePath(dataDir, 's-ok-ipc'))).toBe(true);

    // Late write from the dying old CLI is rejected by the speculative launchGen fence
    writeStatuslineSnapshot(dataDir, 's-ok-ipc', {
      ts: Date.now() + 200, model: 'Gemini 4 Neon (XHigh)', launchGen: 'gen-old', fiveHourPercent: 88, sevenDayPercent: 55,
    });
    expect(getDaemonSessionUsageSnapshot(okDs, 'antigravity')).toBe(base);

    // Replacement CLI write with matching launchGen is accepted
    writeStatuslineSnapshot(dataDir, 's-ok-ipc', {
      ts: Date.now() + 300, model: 'Gemini 4 Neon (XHigh)', launchGen: nextGen, fiveHourPercent: 21, sevenDayPercent: 7,
    });
    expect(getDaemonSessionUsageSnapshot(okDs, 'antigravity')).toEqual({
      ...base, quota: { fiveHourPercent: 21, sevenDayPercent: 7 },
    });

    // 3. In-worker respawn (e.g. crash-park same-model retry) attested via local_process_attestation
    // updates statuslineLaunchGen and marks pre-crash activeModel stale
    const retryDs: any = {
      worker: okWorker,
      workerGeneration: 1,
      activeModel: 'claude-sonnet-5',
      localProcessAttestation: { backendType: 'tmux', credentialIsolated: false, cliSpawnGeneration: 1 },
      session: { sessionId: 's-retry', cliId: 'claude-code', model: 'opus', workerGeneration: 1 },
      workingDir: '/repo',
    };
    const attHandler = loadWorkerPoolMessageHandlers(['local_process_attestation'], {
      ds: retryDs, worker: okWorker, workerGeneration: 1, effectiveCliId: 'claude-code',
      scheduleActiveRuntimePatch: () => {},
    });
    attHandler({
      type: 'local_process_attestation',
      backendType: 'tmux',
      credentialIsolated: false,
      cliSpawnGeneration: 2,
      statuslineLaunchGen: 'gen-retry-2',
    });
    expect(retryDs.statuslineLaunchGen).toBe('gen-retry-2');
    expect(retryDs.statuslineActiveModelStale).toBe(true);
    writeStatuslineSnapshot(dataDir, 's-retry', {
      ts: Date.now(), model: 'claude-opus-5[1m]', launchGen: 'gen-retry-2', fiveHourPercent: 10, sevenDayPercent: 3,
    });
    expect(getDaemonSessionUsageSnapshot(retryDs, 'claude-code')).toEqual({
      ...base, quota: { fiveHourPercent: 10, sevenDayPercent: 3 },
    });
  });

  it('strips 5h/7d rate limits while preserving contextPercent and token stats when showUsageQuota is false', async () => {
    const { cardUsageFooterSegment, contextOverCompactThreshold } = await import('../src/im/lark/md-card.js');
    const claudeBase = { context: { usedTokens: 159_861 }, tokens: { in: 1_400_000, out: 7_800 } };
    vi.spyOn(costCalculator, 'getSessionUsageSnapshot').mockReturnValue(claudeBase as any);
    const now = Date.now();
    writeStatuslineSnapshot(dataDir, 's-hide-claude', {
      ts: now, contextPercent: 91, contextWindowTokens: 1_000_000, fiveHourPercent: 18, sevenDayPercent: 5,
    });
    const showSpy = vi.spyOn(botRegistry, 'resolveShowUsageQuota').mockReturnValue(false);
    vi.spyOn(botRegistry, 'getBot').mockReturnValue({
      config: { cliId: 'claude-code', name: 'claude' },
    } as any);
    const claudeDs = { larkAppId: 'cli_hide_claude', session: { sessionId: 's-hide-claude' }, workingDir: '/repo' } as any;

    const hiddenClaude = getDaemonSessionUsageSnapshot(claudeDs, 'claude-code');
    expect(hiddenClaude).toEqual({
      ...claudeBase,
      quota: { contextPercent: 91, contextWindowTokens: 1_000_000 },
    });
    expect(cardUsageFooterSegment(hiddenClaude, 'zh', 'streaming', { compactHintThreshold: 90 }))
      .toBe('ctx 91% · 建议压缩 · 累计 ↑1.4M ↓7.8K');
    expect(cardUsageFooterSegment(hiddenClaude, 'zh', 'footer')).toBe('ctx 91%');
    expect(contextOverCompactThreshold(hiddenClaude, 90)).toBe(true);

    // Antigravity resumed snapshot with only 5h/7d (no contextPercent) drops quota key and falls back to DB context
    const agyBase = { context: { usedTokens: 230_000, windowTokens: 1_000_000, percentUsed: 23 }, tokens: { in: 300_000, out: 12_000 } };
    vi.mocked(costCalculator.getSessionUsageSnapshot).mockReturnValue(agyBase as any);
    writeStatuslineSnapshot(dataDir, 's-hide-agy', { ts: now, fiveHourPercent: 21, sevenDayPercent: 7 });
    const agyDs = { larkAppId: 'cli_hide_agy', session: { sessionId: 's-hide-agy' }, workingDir: '/repo' } as any;
    const hiddenAgy = getDaemonSessionUsageSnapshot(agyDs, 'antigravity');
    expect(hiddenAgy).toBe(agyBase);
    expect('quota' in hiddenAgy).toBe(false);
    expect(cardUsageFooterSegment(hiddenAgy, 'zh', 'streaming'))
      .toBe('上下文 230K/1M (23%) · 累计 ↑300K ↓12K');

    // Re-enabling immediately restores 5h/7d on the next snapshot read
    showSpy.mockReturnValue(true);
    expect(getDaemonSessionUsageSnapshot(agyDs, 'antigravity')).toEqual({
      ...agyBase,
      quota: { fiveHourPercent: 21, sevenDayPercent: 7 },
    });
  });

  it('recovers same-session proxy placeholder 0%, blocks /clear cross-session leakage, and renders token-only quota', async () => {
    const { cardUsageFooterSegment } = await import('../src/im/lark/md-card.js');
    const { parseStatuslinePayload } = await import('../src/services/statusline-snapshot.js');
    const claudeBase = { context: { usedTokens: 265_921 }, tokens: { in: 8_100_000, out: 29_200 } };
    vi.spyOn(costCalculator, 'getSessionUsageSnapshot').mockReturnValue(claudeBase as any);
    vi.spyOn(botRegistry, 'getBot').mockReturnValue({
      config: { cliId: 'claude-code', name: 'claude' },
    } as any);
    const ds = {
      larkAppId: 'cli_claude_proxy',
      session: { sessionId: 's-placeholder-zero', cliSessionId: 'native-old' },
      workingDir: '/repo',
    } as any;
    const now = Date.now();

    // Case 1: Same native session receives proxy placeholder all-zero usage → recovers 265.9K/1M (27%)
    const sameSessionPlaceholder = parseStatuslinePayload({
      session_id: 'native-old',
      transcript_path: '/home/u/.claude/projects/repo/native-old.jsonl',
      model: { id: 'proxy/custom-model' },
      context_window: {
        used_percentage: 0,
        context_window_size: 1_000_000,
        current_usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 },
      },
    }, now)!;
    writeStatuslineSnapshot(dataDir, 's-placeholder-zero', sameSessionPlaceholder);
    const recoveredFromZero = getDaemonSessionUsageSnapshot(ds, 'claude-code');
    expect(recoveredFromZero.quota).toEqual({
      contextPercent: 27,
      contextUsedTokens: 265_921,
      contextWindowTokens: 1_000_000,
    });
    expect(cardUsageFooterSegment(recoveredFromZero, 'zh', 'streaming'))
      .toBe('ctx 265.9K/1M (27%) · 累计 ↑8.1M ↓29.2K');

    // Case 2: `/clear` rotated to `native-new` with `current_usage: null, used_percentage: 0`
    // while daemon still reads old `native-old` transcript (265,921) → shows `ctx 0%` and clears stale context
    const clearZeroFrame = parseStatuslinePayload({
      session_id: 'native-new',
      transcript_path: '/home/u/.claude/projects/repo/native-new.jsonl',
      model: { id: 'proxy/custom-model' },
      context_window: { used_percentage: 0, context_window_size: 1_000_000, current_usage: null },
    }, now + 1000)!;
    writeStatuslineSnapshot(dataDir, 's-placeholder-zero', clearZeroFrame);
    const clearedZero = getDaemonSessionUsageSnapshot(ds, 'claude-code');
    expect(clearedZero.context).toBeNull();
    expect(clearedZero.quota).toEqual({ contextPercent: 0, contextWindowTokens: 1_000_000 });
    expect(cardUsageFooterSegment(clearedZero, 'zh', 'footer')).toBe('ctx 0%');

    // Case 3: `/clear` rotated to `native-new` with `current_usage: null, used_percentage: null`
    // → clears stale old transcript context so footer omits ctx instead of showing `上下文 265.9K`
    const clearNullFrame = parseStatuslinePayload({
      session_id: 'native-new',
      transcript_path: '/home/u/.claude/projects/repo/native-new.jsonl',
      model: { id: 'proxy/custom-model' },
      context_window: { used_percentage: null, context_window_size: 1_000_000, current_usage: null },
    }, now + 2000)!;
    writeStatuslineSnapshot(dataDir, 's-placeholder-zero', clearNullFrame);
    const clearedNull = getDaemonSessionUsageSnapshot(ds, 'claude-code');
    expect(clearedNull.context).toBeNull();
    expect(cardUsageFooterSegment(clearedNull, 'zh', 'footer')).toBeNull();

    // Case 4: `/clear` rotated to `native-new` and emitted all-zero `current_usage` during overlap window
    // → session mismatch blocks fallback AND clears stale context
    const clearPlaceholderOverlap = parseStatuslinePayload({
      session_id: 'native-new',
      transcript_path: '/home/u/.claude/projects/repo/native-new.jsonl',
      model: { id: 'proxy/custom-model' },
      context_window: {
        used_percentage: 0,
        context_window_size: 1_000_000,
        current_usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 },
      },
    }, now + 3000)!;
    writeStatuslineSnapshot(dataDir, 's-placeholder-zero', clearPlaceholderOverlap);
    const overlapSnap = getDaemonSessionUsageSnapshot(ds, 'claude-code');
    expect(overlapSnap.context).toBeNull();
    expect(overlapSnap.quota).toEqual({ contextWindowTokens: 1_000_000 });
    expect(cardUsageFooterSegment(overlapSnap, 'zh', 'footer')).toBeNull();

    // Case 5: Token-only statusline (`current_usage.input_tokens = 4096`, no percent/window)
    // → renders same-source `ctx 4.1K`, never falls back to stale transcript `上下文 265.9K`
    const tokenOnlyFrame = parseStatuslinePayload({
      session_id: 'native-old',
      model: { id: 'proxy/custom-model' },
      context_window: { current_usage: { input_tokens: 4_096 } },
    }, now + 4000)!;
    writeStatuslineSnapshot(dataDir, 's-placeholder-zero', tokenOnlyFrame);
    const tokenOnlySnap = getDaemonSessionUsageSnapshot(ds, 'claude-code');
    expect(tokenOnlySnap.quota).toEqual({ contextUsedTokens: 4_096 });
    expect(cardUsageFooterSegment(tokenOnlySnap, 'zh', 'footer')).toBe('ctx 4.1K');

    // Case 6: Fresh statusline snapshot with same-source contextUsedTokens + percent + window
    writeStatuslineSnapshot(dataDir, 's-placeholder-zero', {
      ts: now + 5000,
      claudeSessionId: 'native-old',
      contextPercent: 6.1,
      contextUsedTokens: 61_458,
      contextWindowTokens: 1_000_000,
      model: 'proxy/custom-model',
    });
    const withTokens = getDaemonSessionUsageSnapshot(ds, 'claude-code');
    expect(withTokens.quota).toEqual({
      contextPercent: 6,
      contextUsedTokens: 61_458,
      contextWindowTokens: 1_000_000,
    });
    expect(cardUsageFooterSegment(withTokens, 'zh', 'footer')).toBe('ctx 61.5K/1M (6%)');
  });

  it('treats a same-session all-zero frame after /compact as an empty reset, not the pre-compact transcript', async () => {
    const { cardUsageFooterSegment } = await import('../src/im/lark/md-card.js');
    const { parseStatuslinePayload } = await import('../src/services/statusline-snapshot.js');
    // The cost reader preserves the last pre-compact measurement but flags the
    // compact-boundary ordering (covered in cost-calculator.test.ts).
    vi.spyOn(costCalculator, 'getSessionUsageSnapshot').mockReturnValue({
      context: { usedTokens: 265_921 },
      tokens: { in: 8_100_000, out: 29_200 },
      contextCompactResetPending: true,
    } as any);
    vi.spyOn(botRegistry, 'getBot').mockReturnValue({
      config: { cliId: 'claude-code', name: 'claude' },
    } as any);
    const ds = {
      larkAppId: 'cli_claude_compact',
      session: { sessionId: 's-compact-zero', cliSessionId: 'native-compact' },
      workingDir: '/repo',
    } as any;
    const frame = parseStatuslinePayload({
      session_id: 'native-compact',
      transcript_path: '/home/u/.claude/projects/repo/native-compact.jsonl',
      model: { id: 'claude-opus-5' },
      context_window: {
        used_percentage: 0,
        context_window_size: 1_000_000,
        current_usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 },
      },
    }, Date.now())!;
    writeStatuslineSnapshot(dataDir, 's-compact-zero', frame);

    const compactSnap = getDaemonSessionUsageSnapshot(ds, 'claude-code');
    // The stale pre-compact transcript context is nulled...
    expect(compactSnap.context).toBeNull();
    // ...and the verified reset renders explicit 0% with the window; 265921 never enters quota.
    expect(compactSnap.quota).toEqual({ contextPercent: 0, contextWindowTokens: 1_000_000 });
    expect(cardUsageFooterSegment(compactSnap, 'zh', 'footer')).toBe('ctx 0%');
    const compactStreaming = cardUsageFooterSegment(compactSnap, 'zh', 'streaming');
    expect(String(compactStreaming)).toContain('ctx 0%');
    expect(String(compactStreaming)).not.toContain('265.9K');
    // daemon.ts idleAutoCompactContextTokens fallback extraction must not see the pre-compact value.
    const idleFallbackTokens = (compactSnap.quota as any)?.contextUsedTokens ?? compactSnap.context?.usedTokens;
    expect(idleFallbackTokens).toBeUndefined();
  });

  it('fails closed on a placeholder zero frame whose identity is unknown (frame has no sid/path)', async () => {
    const { cardUsageFooterSegment } = await import('../src/im/lark/md-card.js');
    const { parseStatuslinePayload } = await import('../src/services/statusline-snapshot.js');
    vi.spyOn(costCalculator, 'getSessionUsageSnapshot').mockReturnValue({
      context: { usedTokens: 265_921 },
      tokens: null,
    } as any);
    vi.spyOn(botRegistry, 'getBot').mockReturnValue({
      config: { cliId: 'claude-code', name: 'claude' },
    } as any);
    // ds has no cliSessionId and the frame carries no native identity at all.
    const ds = {
      larkAppId: 'cli_claude_unknown',
      session: { sessionId: 's-unknown-zero' },
      workingDir: '/repo',
    } as any;
    const frame = parseStatuslinePayload({
      model: { id: 'proxy/custom-model' },
      context_window: {
        used_percentage: 0,
        context_window_size: 1_000_000,
        current_usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      },
    }, Date.now())!;
    writeStatuslineSnapshot(dataDir, 's-unknown-zero', frame);

    const unknownSnap = getDaemonSessionUsageSnapshot(ds, 'claude-code');
    expect(unknownSnap.context).toBeNull();
    expect(unknownSnap.quota).toEqual({ contextWindowTokens: 1_000_000 });
    expect(cardUsageFooterSegment(unknownSnap, 'zh', 'footer')).toBeNull();
    const streaming = String(cardUsageFooterSegment(unknownSnap, 'zh', 'streaming'));
    expect(streaming).not.toContain('265.9K');
    expect(streaming).not.toContain('上下文');
    const idleFallbackTokens = (unknownSnap.quota as any)?.contextUsedTokens ?? unknownSnap.context?.usedTokens;
    expect(idleFallbackTokens).toBeUndefined();
  });
});

describe('getDaemonSessionUsageSnapshot × cardFooterExtension', () => {
  const cache = __testOnly_cardFooterExtensionCache();
  beforeEach(() => cache.reset());

  it('appends the bot\'s cached extension segments once the command has produced them', async () => {
    const base = { context: null, tokens: { in: 1, out: 2 } };
    vi.spyOn(costCalculator, 'getSessionUsageSnapshot').mockReturnValue(base as any);
    vi.spyOn(botRegistry, 'getBot').mockReturnValue({
      config: { cliId: 'codex', name: 'demo', cardFooterExtension: { command: 'printf "a 1%%\\nb 2%%"' } },
    } as any);
    const session = { session: { sessionId: 's5', larkAppId: 'cli_ext' }, larkAppId: 'cli_ext', workingDir: '/repo' } as any;
    expect(getDaemonSessionUsageSnapshot(session, 'codex' as any)).toBe(base);
    await cache.pending('cli_ext');
    expect(getDaemonSessionUsageSnapshot(session, 'codex' as any)).toEqual({ ...base, extensionSegments: ['a 1%', 'b 2%'] });
  });

  it('exposes the bot-configured CLI to the command, not the session effective CLI', async () => {
    // 缓存按 bot 共享：环境里的 CLI 必须稳定取 bot 配置，不能随触发会话的 CLI 覆盖跳变。
    const base = { context: null, tokens: null };
    vi.spyOn(costCalculator, 'getSessionUsageSnapshot').mockReturnValue(base as any);
    vi.spyOn(botRegistry, 'getBot').mockReturnValue({
      config: { cliId: 'codex', name: 'demo', cardFooterExtension: { command: 'printf \'%s\' "$BOTMUX_CLI_ID"' } },
    } as any);
    const session = { session: { sessionId: 's6', larkAppId: 'cli_envcli' }, larkAppId: 'cli_envcli', workingDir: '/repo' } as any;
    getDaemonSessionUsageSnapshot(session, 'opencode');
    await cache.pending('cli_envcli');
    expect(getDaemonSessionUsageSnapshot(session, 'opencode')).toEqual({ ...base, extensionSegments: ['codex'] });
  });
});
