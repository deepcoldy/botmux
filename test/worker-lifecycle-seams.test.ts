/**
 * Behavioral unit & wiring tests for pure worker lifecycle seams extracted from
 * `src/worker.ts` into `src/core/worker-lifecycle-seams.ts`.
 *
 * Covers the regression invariants formerly trapped in worker.ts closures:
 *  1. `applyLaunchSettingsFromIpc` — tri-state launch-setting merge before the
 *     restart coalescing guard (#681 / #773) and parked-only message patches.
 *  2. `decideFirstPromptTimeoutGateAction` — 15s soft timeout never opens the
 *     anti-startup-selector ready gate or cancels settle; hard cap does.
 *  3. `decideResumeFallbackToFresh` — Tier-0 (`no-exact-id`), Tier-1
 *     (`probe-missing`), Tier-2 (`restart-loop`) demotion and first-turn Claude
 *     `lost: false` notice suppression.
 *  4. `fenceToGeneration` / `createBackendGenerationFence` — stale post-kill
 *     `onTaskDone` / `onTurnFinal` / `onExit` / `onData` callbacks cannot touch
 *     the replacement generation (#588).
 *  5. `decideSandboxPaneRelayReattachSafety` — Linux inode-bound bwrap &
 *     macOS Seatbelt relay outbox / tree-flavour reattach safety.
 *  6. `shouldUseBwrapArgsFile` — `--args` file compaction for tmux/hc (#1580).
 */
import { describe, expect, it, vi } from 'vitest';
import {
  applyLaunchSettingsFromIpc,
  createBackendGenerationFence,
  decideFirstPromptTimeoutGateAction,
  decideResumeFallbackToFresh,
  decideSandboxPaneRelayReattachSafety,
  fenceToGeneration,
  shouldUseBwrapArgsFile,
  type LaunchSettingsIpcTarget,
} from '../src/core/worker-lifecycle-seams.js';
import { ReadyGate } from '../src/utils/ready-gate.js';
import { loadWorkerFunction, loadWorkerMessageHandler } from './helpers/worker-function-harness.js';

// ── 1. applyLaunchSettingsFromIpc ────────────────────────────────────────────

describe('applyLaunchSettingsFromIpc', () => {
  function snapshot(): LaunchSettingsIpcTarget {
    return {
      workingDir: '/repo/original',
      env: { API_BASE: 'https://old.example', KEEP: '1' },
      envUnset: ['OLD_UNSET'],
      envFingerprint: 'fp-old',
      model: 'claude-opus-old',
      reasoningEffort: 'high',
      qoderReasoningEffort: 'medium',
      codexAppResumePin: 'model-effort',
      reasoningEffortOptional: false,
      claudeAdvisor: { mode: 'on', model: 'opus' },
      codexRpcInput: true,
      traexAutoModel: { enabled: true, models: ['m1'] },
      larkToolBinding: true,
      triggerUserAuth: { enabled: true, tools: ['lark-cli'] },
      startupCommands: ['/effort high'],
      launchShell: 'zsh',
      replyDelivery: 'transcript',
      qoderPermissionMode: 'yolo',
      disableCliBypass: false,
    };
  }

  it('returns an inert result and does not throw when lastInitConfig is null or undefined', () => {
    expect(applyLaunchSettingsFromIpc(null, { type: 'restart', model: 'sonnet' })).toEqual({
      traexReconfigure: false,
      startupCommandsChanged: false,
    });
    expect(applyLaunchSettingsFromIpc(undefined, { type: 'message', model: null })).toEqual({
      traexReconfigure: false,
      startupCommandsChanged: false,
    });
  });

  it('restart IPC: preserves snapshot for undefined fields, clears for null, overrides for values (#681 / #773)', () => {
    // undefined (legacy daemon / lookup failed) retains the entire fork snapshot
    const kept = snapshot();
    const keptRes = applyLaunchSettingsFromIpc(kept, { type: 'restart' });
    expect(kept).toEqual(snapshot());
    expect(keptRes).toEqual({ traexReconfigure: false, startupCommandsChanged: false });

    // null explicitly clears fields (and turns larkToolBinding into false)
    const cleared = snapshot();
    const clearedRes = applyLaunchSettingsFromIpc(cleared, {
      type: 'restart',
      env: null,
      envUnset: null,
      model: null,
      reasoningEffort: null,
      qoderReasoningEffort: null,
      codexAppResumePin: null,
      claudeAdvisor: null,
      traexAutoModel: null,
      larkToolBinding: null,
      triggerUserAuth: null,
      startupCommands: null,
      launchShell: null,
      qoderPermissionMode: null,
    });
    expect(cleared.env).toBeUndefined();
    expect(cleared.envUnset).toBeUndefined();
    expect(cleared.model).toBeUndefined();
    expect(cleared.reasoningEffort).toBeUndefined();
    expect(cleared.qoderReasoningEffort).toBeUndefined();
    expect(cleared.codexAppResumePin).toBeUndefined();
    expect(cleared.claudeAdvisor).toBeUndefined();
    expect(cleared.traexAutoModel).toBeUndefined();
    expect(cleared.larkToolBinding).toBe(false);
    expect(cleared.triggerUserAuth).toBeUndefined();
    expect(cleared.startupCommands).toBeUndefined();
    expect(cleared.launchShell).toBeUndefined();
    expect(cleared.qoderPermissionMode).toBeUndefined();
    expect(cleared.workingDir).toBe('/repo/original');
    expect(clearedRes).toEqual({ traexReconfigure: true, startupCommandsChanged: true });

    // explicit values override snapshot and copy startupCommands defensively
    const updated = snapshot();
    const cmds = ['/effort max', '/compact'];
    const updatedRes = applyLaunchSettingsFromIpc(updated, {
      type: 'restart',
      updateWorkingDir: '/repo/moved',
      env: { API_BASE: 'https://new.example' },
      envUnset: ['NEW_UNSET'],
      envFingerprint: 'fp-new',
      model: 'claude-sonnet-new',
      reasoningEffort: 'low',
      codexRpcInput: false,
      larkToolBinding: false,
      startupCommands: cmds,
      launchShell: 'bash',
      replyDelivery: 'send',
      qoderPermissionMode: 'acceptEdits',
      disableCliBypass: true,
    });
    cmds.push('/mutated');
    expect(updated).toMatchObject({
      workingDir: '/repo/moved',
      env: { API_BASE: 'https://new.example' },
      envUnset: ['NEW_UNSET'],
      envFingerprint: 'fp-new',
      model: 'claude-sonnet-new',
      reasoningEffort: 'low',
      codexRpcInput: false,
      larkToolBinding: false,
      startupCommands: ['/effort max', '/compact'],
      launchShell: 'bash',
      replyDelivery: 'send',
      qoderPermissionMode: 'acceptEdits',
      disableCliBypass: true,
    });
    expect(updatedRes).toEqual({ traexReconfigure: true, startupCommandsChanged: true });
  });

  it('message IPC: applies model/larkToolBinding always, and delivery/launch fields only when crash-parked', () => {
    const live = snapshot();
    applyLaunchSettingsFromIpc(
      live,
      {
        type: 'message',
        model: 'gpt-next',
        reasoningEffort: null,
        larkToolBinding: null,
        triggerUserAuth: null,
        startupCommands: ['/effort xhigh'],
        launchShell: 'fish',
        replyDelivery: 'send',
        qoderPermissionMode: 'auto',
        disableCliBypass: true,
      },
      { parkedRespawnPending: false },
    );
    expect(live.model).toBe('gpt-next');
    expect(live.reasoningEffort).toBeUndefined();
    expect(live.larkToolBinding).toBe(false);
    expect(live.triggerUserAuth).toBeUndefined();
    // Live pane keeps its running launch/delivery snapshot intact.
    expect(live.startupCommands).toEqual(['/effort high']);
    expect(live.launchShell).toBe('zsh');
    expect(live.replyDelivery).toBe('transcript');
    expect(live.qoderPermissionMode).toBe('yolo');
    expect(live.disableCliBypass).toBe(false);

    const parked = snapshot();
    applyLaunchSettingsFromIpc(
      parked,
      {
        type: 'message',
        model: null,
        larkToolBinding: true,
        startupCommands: ['/effort xhigh'],
        launchShell: 'fish',
        replyDelivery: 'send',
        qoderPermissionMode: 'auto',
        disableCliBypass: true,
      },
      { parkedRespawnPending: true },
    );
    expect(parked.model).toBeUndefined();
    expect(parked.larkToolBinding).toBe(true);
    expect(parked.startupCommands).toEqual(['/effort xhigh']);
    expect(parked.launchShell).toBe('fish');
    expect(parked.replyDelivery).toBe('send');
    expect(parked.qoderPermissionMode).toBe('auto');
    expect(parked.disableCliBypass).toBe(true);
  });

  it('worker case "restart" applies launch settings BEFORE the in-flight merge guard (#681 / #773)', async () => {
    const lastInitConfig: LaunchSettingsIpcTarget & { cliId: string; backendType: string } = {
      cliId: 'claude-code',
      backendType: 'tmux',
      workingDir: '/repo/old',
      env: { TOKEN_ENV: 'old' },
      model: 'opus-old',
      larkToolBinding: true,
    };
    const foldRestartIntoWindow = vi.fn(() => 'keep');
    const scope: Record<string, unknown> = {
      lastInitConfig,
      codexAutoUpgrade: undefined,
      effectiveBackendType: 'tmux',
      cliRestartInProgress: true,
      tmuxRestartTimer: null,
      pendingStatuslineLaunchGen: undefined,
      foldRestartIntoWindow,
      configureTraexAutoModel: vi.fn(),
      log: vi.fn(),
      send: vi.fn(),
    };
    const handleRestart = loadWorkerMessageHandler('restart', scope);
    await handleRestart({
      type: 'restart',
      attemptId: 'att-merged',
      updateWorkingDir: '/repo/new',
      env: { TOKEN_ENV: 'new' },
      model: null,
      larkToolBinding: null,
    });
    // Coalesced into the in-flight restart, yet lastInitConfig already carries
    // every updated setting for the pending respawn.
    expect(foldRestartIntoWindow).toHaveBeenCalledWith('att-merged');
    expect(lastInitConfig.workingDir).toBe('/repo/new');
    expect(lastInitConfig.env).toEqual({ TOKEN_ENV: 'new' });
    expect(lastInitConfig.model).toBeUndefined();
    expect(lastInitConfig.larkToolBinding).toBe(false);
  });
});

// ── 2. decideFirstPromptTimeoutGateAction ────────────────────────────────────

describe('decideFirstPromptTimeoutGateAction', () => {
  it.each([
    { forced: false, gateHolding: true, expected: { releaseGate: false, cancelSettle: false } },
    { forced: false, gateHolding: false, expected: { releaseGate: false, cancelSettle: false } },
    { forced: true, gateHolding: true, expected: { releaseGate: true, cancelSettle: true } },
    { forced: true, gateHolding: false, expected: { releaseGate: false, cancelSettle: true } },
  ])('forced=$forced, gateHolding=$gateHolding → $expected', ({ forced, gateHolding, expected }) => {
    expect(decideFirstPromptTimeoutGateAction({ forced, gateHolding })).toEqual(expected);
  });

  it('worker releaseFirstPromptTimeout keeps an armed ReadyGate closed on 15s soft timeout and opens it only at forced hard cap', () => {
    const makeScope = () => {
      const gate = new ReadyGate();
      gate.arm();
      const backend = { id: 'be-1' };
      const releaseReadyGate = vi.fn(() => { gate.receive(); });
      const cancelFirstFlushSettle = vi.fn();
      const flushPending = vi.fn();
      const scope: Record<string, unknown> = {
        awaitingFirstPrompt: true,
        backend,
        firstPromptBackend: backend,
        cliSpawnGeneration: 1,
        firstPromptGeneration: 1,
        cliRestartInProgress: false,
        replacementSpawnInProgress: false,
        holdFirstPromptForStartupBlocker: () => false,
        idleDetector: undefined,
        traexNativeStartupInputIsPending: () => false,
        startupProgramStatusBlocksDelivery: () => false,
        adapterInputBoxReady: () => true,
        shouldReleaseFirstPromptTimeout: () => true,
        cliAdapter: { deferFirstPromptTimeoutUntilReady: false, readyPattern: /❯/ },
        FIRST_PROMPT_HARD_TIMEOUT_MS: 90_000,
        codexModelMigrationCheckNeeded: () => false,
        awaitingPostSessionStartPromptEvidence: false,
        restartInterruptionScanEligible: false,
        clearPostHookEvidenceFallback: vi.fn(),
        renderer: { markNewTurn: vi.fn() },
        cliName: () => 'Claude Code',
        log: vi.fn(),
        readyGate: gate,
        releaseReadyGate,
        cancelFirstFlushSettle,
        reattachOpenTurnGate: false,
        lastInitConfig: { cliId: 'claude-code' },
        runtimePtyInputPolicy: () => ({ supportsTypeAhead: true }),
        decideHardTimeoutAction: () => 'flush',
        settleTimeoutRestartBeforeFlush: vi.fn(),
        shouldArmFirstPromptTimeoutPromptSeed: () => false,
        hasPendingInputForFlush: () => true,
        webTerminalInputGeneration: 0,
        webTerminalInputGenerationAtBoundary: 0,
        flushPending,
        markPromptReady: vi.fn(),
        cfg: { cliId: 'claude-code', resume: false },
      };
      return { gate, scope, releaseReadyGate, cancelFirstFlushSettle, flushPending };
    };

    // 15s soft timeout (forced=false): gate stays armed, settle is NOT cancelled
    const soft = makeScope();
    const runSoft = loadWorkerFunction<(elapsedMs: number, forced: boolean) => void>('releaseFirstPromptTimeout', soft.scope);
    runSoft(15_000, false);
    expect(soft.gate.shouldHold()).toBe(true);
    expect(soft.releaseReadyGate).not.toHaveBeenCalled();
    expect(soft.cancelFirstFlushSettle).not.toHaveBeenCalled();

    // 90s hard cap (forced=true): gate is released AND settle is cancelled
    const hard = makeScope();
    const runHard = loadWorkerFunction<(elapsedMs: number, forced: boolean) => void>('releaseFirstPromptTimeout', hard.scope);
    runHard(90_000, true);
    expect(hard.gate.shouldHold()).toBe(false);
    expect(hard.releaseReadyGate).toHaveBeenCalledWith('first-prompt hard timeout');
    expect(hard.cancelFirstFlushSettle).toHaveBeenCalledOnce();
  });
});

// ── 3. decideResumeFallbackToFresh ───────────────────────────────────────────

describe('decideResumeFallbackToFresh', () => {
  const base = {
    resume: true,
    cliSessionId: 'native-sid-1',
    resumeRequiresCliSessionId: false,
    willReattachPersistent: false,
    sharedClient: false,
    consecutiveInWorkerRestarts: 0,
    keepsExactResumeAcrossRestarts: false,
    codexAutoUpgradeRestoring: false,
    hasExactResumeSessionId: false,
    skipTier1ScratchProbe: false,
    hasClaudeDataDir: false,
    cliTranscriptEverExisted: true,
  };

  it('never demotes and skips disk probe when resume=false', () => {
    const probe = vi.fn(() => false);
    const res = decideResumeFallbackToFresh({ ...base, resume: false, cliSessionId: undefined, resumeRequiresCliSessionId: true, probeResumeTarget: probe });
    expect(res).toMatchObject({ demote: false, lost: false, missingExactResumeId: false, tier2ForceFresh: false, tier1ProbeFalse: false });
    expect(probe).not.toHaveBeenCalled();
  });

  it('never demotes and skips probe on persistent reattach even when id is missing or restarts >= 2', () => {
    const probe = vi.fn(() => false);
    const res = decideResumeFallbackToFresh({
      ...base,
      willReattachPersistent: true,
      cliSessionId: undefined,
      resumeRequiresCliSessionId: true,
      consecutiveInWorkerRestarts: 3,
      probeResumeTarget: probe,
    });
    expect(res.demote).toBe(false);
    expect(res.missingExactResumeId).toBe(false);
    expect(probe).not.toHaveBeenCalled();
  });

  it('Tier-0 (no-exact-id): demotes precise-id-only adapters with missing cliSessionId, skips probe, reports lost=true', () => {
    const probe = vi.fn(() => true);
    const res = decideResumeFallbackToFresh({
      ...base,
      cliSessionId: undefined,
      resumeRequiresCliSessionId: true,
      hasClaudeDataDir: true,
      cliTranscriptEverExisted: false,
      probeResumeTarget: probe,
    });
    expect(res).toMatchObject({
      demote: true,
      lost: true,
      tier: 'no-exact-id',
      missingExactResumeId: true,
      tier1ProbeFalse: false,
      tier2ForceFresh: false,
    });
    expect(res.reason).toContain('no persisted CLI session id');
    expect(probe).not.toHaveBeenCalled();
  });

  it('Tier-0 does NOT fire when a persisted cliSessionId is present; Tier-1 probe runs instead', () => {
    const probe = vi.fn(() => true);
    const res = decideResumeFallbackToFresh({
      ...base,
      cliSessionId: 'cursor-chat-1',
      resumeRequiresCliSessionId: true,
      probeResumeTarget: probe,
    });
    expect(res.demote).toBe(false);
    expect(res.missingExactResumeId).toBe(false);
    expect(probe).toHaveBeenCalledOnce();
  });

  it('Tier-1 (probe-missing): explicit false demotes; true or undefined keeps resume', () => {
    expect(decideResumeFallbackToFresh({ ...base, probeResumeTarget: () => true }).demote).toBe(false);
    expect(decideResumeFallbackToFresh({ ...base, probeResumeTarget: () => undefined }).demote).toBe(false);

    const missing = decideResumeFallbackToFresh({ ...base, probeResumeTarget: () => false });
    expect(missing).toMatchObject({
      demote: true,
      lost: true,
      tier: 'probe-missing',
      tier1ProbeFalse: true,
    });
  });

  it('Tier-1 & Tier-2 suppress lost=true (report lost=false) for Claude-family first-turn launch recovery without transcript', () => {
    const tier1 = decideResumeFallbackToFresh({
      ...base,
      hasClaudeDataDir: true,
      cliTranscriptEverExisted: false,
      probeResumeTarget: () => false,
    });
    expect(tier1).toMatchObject({ demote: true, lost: false, tier: 'probe-missing' });

    const tier2 = decideResumeFallbackToFresh({
      ...base,
      hasClaudeDataDir: true,
      cliTranscriptEverExisted: false,
      consecutiveInWorkerRestarts: 2,
    });
    expect(tier2).toMatchObject({ demote: true, lost: false, tier: 'restart-loop' });

    // Once a transcript existed, history really is lost.
    const existed = decideResumeFallbackToFresh({
      ...base,
      hasClaudeDataDir: true,
      cliTranscriptEverExisted: true,
      probeResumeTarget: () => false,
    });
    expect(existed).toMatchObject({ demote: true, lost: true, tier: 'probe-missing' });
  });

  it('Tier-1 probe is skipped for scratch overlay sessions and shared server clients', () => {
    const probe = vi.fn(() => false);
    expect(decideResumeFallbackToFresh({ ...base, skipTier1ScratchProbe: true, probeResumeTarget: probe }).demote).toBe(false);
    expect(decideResumeFallbackToFresh({ ...base, sharedClient: true, consecutiveInWorkerRestarts: 5, probeResumeTarget: probe }).demote).toBe(false);
    expect(probe).not.toHaveBeenCalled();
  });

  it('Tier-2 threshold is inclusive of 2 restarts but not 1', () => {
    const probe = vi.fn(() => true);
    const once = decideResumeFallbackToFresh({
      ...base,
      consecutiveInWorkerRestarts: 1,
      probeResumeTarget: probe,
    });
    expect(once.demote).toBe(false);
    expect(once.tier2ForceFresh).toBe(false);
    expect(probe).toHaveBeenCalledOnce();
    probe.mockClear();

    const twice = decideResumeFallbackToFresh({
      ...base,
      consecutiveInWorkerRestarts: 2,
      probeResumeTarget: probe,
    });
    expect(twice.demote).toBe(true);
    expect(twice.tier2ForceFresh).toBe(true);
    expect(probe).not.toHaveBeenCalled();
  });

  it('Tier-2 (restart-loop): triggers at 2+ restarts, takes precedence over Tier-0, and respects exact-resume locks', () => {
    const probe = vi.fn(() => true);
    const loop = decideResumeFallbackToFresh({
      ...base,
      cliSessionId: undefined,
      resumeRequiresCliSessionId: true,
      consecutiveInWorkerRestarts: 2,
      probeResumeTarget: probe,
    });
    expect(loop).toMatchObject({
      demote: true,
      lost: true,
      tier: 'restart-loop',
      tier2ForceFresh: true,
    });
    expect(loop.reason).toContain('x2');
    expect(probe).not.toHaveBeenCalled();

    // Locks suppress Tier-2 force-fresh:
    expect(decideResumeFallbackToFresh({ ...base, consecutiveInWorkerRestarts: 3, keepsExactResumeAcrossRestarts: true, probeResumeTarget: () => true }).demote).toBe(false);
    expect(decideResumeFallbackToFresh({ ...base, consecutiveInWorkerRestarts: 3, codexAutoUpgradeRestoring: true, probeResumeTarget: () => true }).demote).toBe(false);
    expect(decideResumeFallbackToFresh({ ...base, consecutiveInWorkerRestarts: 3, hasExactResumeSessionId: true, probeResumeTarget: () => true }).demote).toBe(false);
  });
});

// ── 4. fenceToGeneration / createBackendGenerationFence ──────────────────────

describe('createBackendGenerationFence / fenceToGeneration', () => {
  interface FakeBackend {
    id: string;
    taskDoneCb?: () => void;
    turnFinalCb?: (text: string, turnId?: string) => void;
    exitCb?: (code: number | null, signal?: number) => void;
    dataCb?: (chunk: string) => void;
    onTaskDone(cb: () => void): void;
    onTurnFinal(cb: (text: string, turnId?: string) => void): void;
    onExit(cb: (code: number | null, signal?: number) => void): void;
    onData(cb: (chunk: string) => void): void;
  }

  function makeFakeBackend(id: string): FakeBackend {
    const be: FakeBackend = {
      id,
      onTaskDone(cb) { be.taskDoneCb = cb; },
      onTurnFinal(cb) { be.turnFinalCb = cb; },
      onExit(cb) { be.exitCb = cb; },
      onData(cb) { be.dataCb = cb; },
    };
    return be;
  }

  it('forwards callbacks while observedBackend is current and blocks stale post-kill / post-replace callbacks (#588)', () => {
    const gen1 = makeFakeBackend('gen-1');
    const gen2 = makeFakeBackend('gen-2');
    let currentBackend: FakeBackend | null = gen1;

    const markPromptReady = vi.fn();
    const deliverFinal = vi.fn();
    const handleExit = vi.fn();
    const onPtyData = vi.fn();
    const onStaleExit = vi.fn();

    const fence1 = createBackendGenerationFence(gen1, () => currentBackend);
    gen1.onTaskDone(fence1.guard(() => markPromptReady('gen-1')));
    gen1.onTurnFinal(fence1.guard((text, turnId) => deliverFinal('gen-1', text, turnId)));
    gen1.onExit(fence1.guard((code, signal) => handleExit('gen-1', code, signal), onStaleExit));
    gen1.onData(fence1.guard(chunk => onPtyData('gen-1', chunk)));

    // Active generation executes normally.
    expect(fence1.isCurrent()).toBe(true);
    gen1.dataCb!('hello');
    gen1.turnFinalCb!('answer-1', 'turn-1');
    gen1.taskDoneCb!();
    expect(onPtyData).toHaveBeenCalledWith('gen-1', 'hello');
    expect(deliverFinal).toHaveBeenCalledWith('gen-1', 'answer-1', 'turn-1');
    expect(markPromptReady).toHaveBeenCalledWith('gen-1');

    // Kill gen-1 (backend becomes null) → late async taskDoneCb/turnFinal/exit must NOT reach current turn.
    markPromptReady.mockClear();
    deliverFinal.mockClear();
    onPtyData.mockClear();
    currentBackend = null;
    expect(fence1.isCurrent()).toBe(false);
    gen1.taskDoneCb!();
    gen1.turnFinalCb!('late-answer', 'turn-1');
    gen1.dataCb!('stale-bytes');
    gen1.exitCb!(0, undefined);
    expect(markPromptReady).not.toHaveBeenCalled();
    expect(deliverFinal).not.toHaveBeenCalled();
    expect(onPtyData).not.toHaveBeenCalled();
    expect(handleExit).not.toHaveBeenCalled();
    expect(onStaleExit).toHaveBeenCalledWith(0, undefined);

    // Install replacement gen-2 → gen-2 runs while gen-1 stays permanently fenced.
    currentBackend = gen2;
    const fence2 = createBackendGenerationFence(gen2, () => currentBackend);
    gen2.onTaskDone(fence2.guard(() => markPromptReady('gen-2')));
    gen2.onTurnFinal(fence2.guard((text, turnId) => deliverFinal('gen-2', text, turnId)));
    gen2.onExit(fence2.guard((code, signal) => handleExit('gen-2', code, signal)));

    gen1.taskDoneCb!();
    gen1.turnFinalCb!('ghost-final', 'turn-2');
    expect(markPromptReady).not.toHaveBeenCalled();
    expect(deliverFinal).not.toHaveBeenCalled();

    gen2.turnFinalCb!('real-final', 'turn-2');
    gen2.taskDoneCb!();
    gen2.exitCb!(1, 15);
    expect(deliverFinal).toHaveBeenCalledWith('gen-2', 'real-final', 'turn-2');
    expect(markPromptReady).toHaveBeenCalledWith('gen-2');
    expect(handleExit).toHaveBeenCalledWith('gen-2', 1, 15);
  });

  it('only forwards Riff access URLs from the current backend with the live turn identity (#6413)', () => {
    function urlBackend() {
      let emit: (url: string) => void;
      return {
        onAccessUrl(cb: (url: string) => void) { emit = cb; },
        publish(url: string) { emit(url); },
      };
    }
    const first = urlBackend(), second = urlBackend();
    const scope = {
      backend: first as ReturnType<typeof urlBackend> | null,
      send: vi.fn(),
      bindSessionRuntimeCallback: (callback: (url: string) => void) => callback,
      currentBotmuxTurnId: 'first',
      currentBotmuxDispatchAttempt: 1,
    };
    const wire = loadWorkerFunction<(backend: typeof first) => void>('wireBackendAccessUrl', scope);
    wire(first);
    first.publish('https://example.com/first');
    scope.backend = null;
    first.publish('https://example.com/after-kill');
    scope.backend = second;
    wire(second);
    scope.currentBotmuxTurnId = 'replacement';
    scope.currentBotmuxDispatchAttempt = 2;
    second.publish('https://example.com/second');
    first.publish('https://example.com/stale');
    expect(scope.send.mock.calls).toEqual([
      [{ type: 'riff_access_url', accessUrl: 'https://example.com/first', turnId: 'first', dispatchAttempt: 1 }],
      [{ type: 'riff_access_url', accessUrl: 'https://example.com/second', turnId: 'replacement', dispatchAttempt: 2 }],
    ]);
  });

  it('fenceToGeneration returns the wrapped return value when current and undefined when stale', () => {
    const a = { id: 'a' };
    const b = { id: 'b' };
    let active: { id: string } | null = a;
    const fn = fenceToGeneration(a, () => active, (n: number) => n * 2);
    expect(fn(21)).toBe(42);
    active = b;
    expect(fn(21)).toBeUndefined();
  });

  it('worker bindSessionBackendExit blocks stale exit callbacks via fenceToGeneration', () => {
    const gen1 = { id: 'gen-1' };
    const gen2 = { id: 'gen-2' };
    const onExit = vi.fn();
    const send = vi.fn();
    const scope: Record<string, unknown> = {
      backend: gen1,
      intentionalRestartBackend: null,
      intentionallyRetiredBackends: new WeakSet(),
      workerSessionEventScope: null,
      bindSessionRuntimeCallback: <T extends (...args: any[]) => any>(cb: T) => cb,
      send,
    };
    const bindExit = loadWorkerFunction<(cb: (code: number | null, signal?: number) => void) => (code: number | null, signal?: number) => void>(
      'bindSessionBackendExit',
      scope,
    );
    const wrapped = bindExit(onExit);

    // Replace active backend before gen-1 reports exit.
    scope.backend = gen2;
    wrapped(0, undefined);
    expect(onExit).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();

    // Still passes through when gen-1 is active.
    scope.backend = gen1;
    wrapped(1, 9);
    expect(onExit).toHaveBeenCalledWith(1, 9);
  });

  it('worker handleBackendTaskDone consumes a retired boundary from a stale generation without re-arming', () => {
    const gen1 = { id: 'gen-1' };
    const gen2 = { id: 'gen-2' };
    const log = vi.fn();
    const markPromptReady = vi.fn();
    const scope: Record<string, unknown> = {
      backend: gen1,
      fatalWorkerErrorPending: false,
      mojoRetiredBoundaryPending: true,
      cliName: () => 'mojo',
      log,
      markPromptReady,
    };
    const handleTaskDone = loadWorkerFunction<(observedBackend: unknown) => void>(
      'handleBackendTaskDone',
      scope,
    );

    // Current generation consumes the marker and deliberately leaves readiness held.
    handleTaskDone(gen1);
    expect(scope.mojoRetiredBoundaryPending).toBe(false);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('retired turn finished'));
    expect(markPromptReady).not.toHaveBeenCalled();

    // A late taskDone from the replaced generation must still clear the old marker,
    // but must not log the current-turn boundary or re-arm readiness.
    scope.mojoRetiredBoundaryPending = true;
    scope.backend = gen2;
    handleTaskDone(gen1);
    expect(scope.mojoRetiredBoundaryPending).toBe(false);
    expect(log).toHaveBeenCalledTimes(1);
    expect(markPromptReady).not.toHaveBeenCalled();

    // The replacement generation's normal taskDone re-arms queued follow-ups.
    scope.backend = gen2;
    handleTaskDone(gen2);
    expect(log).toHaveBeenCalledTimes(2);
    expect(markPromptReady).toHaveBeenCalledOnce();

    // A fatal error returns before consuming or re-arming.
    scope.mojoRetiredBoundaryPending = true;
    scope.fatalWorkerErrorPending = true;
    handleTaskDone(gen2);
    expect(scope.mojoRetiredBoundaryPending).toBe(true);
    expect(markPromptReady).toHaveBeenCalledOnce();
  });
});

// ── 5. decideSandboxPaneRelayReattachSafety ──────────────────────────────────

describe('decideSandboxPaneRelayReattachSafety', () => {
  const base = {
    platform: 'linux' as const,
    sandboxRequested: false,
    scratchRequested: false,
    credentialOnlyBwrap: false,
    isolationMarkerMatches: true,
    requestedTreeFlavour: 'direct',
    readRecordedTreeFlavour: () => 'direct',
    canAttachScratch: () => true,
    canAttachSandboxOutbox: () => true,
    canAttachCredentialOnlyOutbox: () => true,
  };

  it('Linux credential-only bwrap: lost outbox forces cold spawn (isolationMarkerReattachSafe=false)', () => {
    const attachCred = vi.fn(() => false);
    const res = decideSandboxPaneRelayReattachSafety({
      ...base,
      credentialOnlyBwrap: true,
      requestedTreeFlavour: 'credential-only',
      readRecordedTreeFlavour: () => 'credential-only',
      canAttachCredentialOnlyOutbox: attachCred,
    });
    expect(res).toEqual({
      paneRelayBoundByInode: true,
      paneRequiresSeatbeltRelay: false,
      recordedTreeFlavour: 'credential-only',
      paneRelayReattachable: false,
      isolationMarkerReattachSafe: false,
      mismatchReason: 'relay-outbox-missing',
    });
    expect(attachCred).toHaveBeenCalledOnce();

    const ok = decideSandboxPaneRelayReattachSafety({
      ...base,
      credentialOnlyBwrap: true,
      requestedTreeFlavour: 'credential-only',
      readRecordedTreeFlavour: () => 'credential-only',
      canAttachCredentialOnlyOutbox: () => true,
    });
    expect(ok.paneRelayReattachable).toBe(true);
    expect(ok.isolationMarkerReattachSafe).toBe(true);
    expect(ok.mismatchReason).toBeNull();
  });

  it('Linux tree-flavour mismatch (e.g. oncall vs scratch) rejects reattach without probing outbox', () => {
    const attachScratch = vi.fn(() => true);
    const res = decideSandboxPaneRelayReattachSafety({
      ...base,
      sandboxRequested: true,
      scratchRequested: true,
      requestedTreeFlavour: 'scratch',
      readRecordedTreeFlavour: () => 'direct',
      canAttachScratch: attachScratch,
    });
    expect(res.paneRelayReattachable).toBe(false);
    expect(res.isolationMarkerReattachSafe).toBe(false);
    expect(res.mismatchReason).toBe('tree-flavour-mismatch');
    expect(attachScratch).not.toHaveBeenCalled();
  });

  it('Linux scratch and oncall sandbox probe their respective attach handlers', () => {
    const attachScratch = vi.fn(() => true);
    const attachOutbox = vi.fn(() => false);
    expect(decideSandboxPaneRelayReattachSafety({
      ...base,
      sandboxRequested: true,
      scratchRequested: true,
      requestedTreeFlavour: 'scratch',
      readRecordedTreeFlavour: () => 'scratch',
      canAttachScratch: attachScratch,
      canAttachSandboxOutbox: attachOutbox,
    }).isolationMarkerReattachSafe).toBe(true);
    expect(attachScratch).toHaveBeenCalledOnce();
    expect(attachOutbox).not.toHaveBeenCalled();

    const oncallMissing = decideSandboxPaneRelayReattachSafety({
      ...base,
      sandboxRequested: true,
      scratchRequested: false,
      requestedTreeFlavour: 'direct',
      readRecordedTreeFlavour: () => 'direct',
      canAttachSandboxOutbox: () => false,
    });
    expect(oncallMissing.isolationMarkerReattachSafe).toBe(false);
    expect(oncallMissing.mismatchReason).toBe('relay-outbox-missing');
  });

  it('macOS darwin non-scratch oncall requires Seatbelt outbox; darwin scratch does not probe', () => {
    const readFlavour = vi.fn(() => 'direct');
    const missing = decideSandboxPaneRelayReattachSafety({
      ...base,
      platform: 'darwin',
      sandboxRequested: true,
      scratchRequested: false,
      readRecordedTreeFlavour: readFlavour,
      canAttachSandboxOutbox: () => false,
    });
    expect(missing).toEqual({
      paneRelayBoundByInode: false,
      paneRequiresSeatbeltRelay: true,
      recordedTreeFlavour: null,
      paneRelayReattachable: false,
      isolationMarkerReattachSafe: false,
      mismatchReason: 'relay-outbox-missing',
    });
    expect(readFlavour).not.toHaveBeenCalled();

    const scratchAttach = vi.fn(() => false);
    const darwinScratch = decideSandboxPaneRelayReattachSafety({
      ...base,
      platform: 'darwin',
      sandboxRequested: true,
      scratchRequested: true,
      canAttachScratch: scratchAttach,
      canAttachSandboxOutbox: scratchAttach,
    });
    expect(darwinScratch.paneRelayReattachable).toBe(true);
    expect(darwinScratch.isolationMarkerReattachSafe).toBe(true);
    expect(scratchAttach).not.toHaveBeenCalled();
  });

  it('isolationMarkerMatches=false always yields isolationMarkerReattachSafe=false', () => {
    const res = decideSandboxPaneRelayReattachSafety({
      ...base,
      isolationMarkerMatches: false,
    });
    expect(res.paneRelayReattachable).toBe(true);
    expect(res.isolationMarkerReattachSafe).toBe(false);
  });
});

// ── 6. shouldUseBwrapArgsFile ────────────────────────────────────────────────

describe('shouldUseBwrapArgsFile', () => {
  it('enables bwrap --args file for tmux and hc backends (#1580)', () => {
    expect(shouldUseBwrapArgsFile('tmux')).toBe(true);
    expect(shouldUseBwrapArgsFile('hc')).toBe(true);
  });

  it.each(['pty', 'zellij', 'herdr', 'zmx', 'riff', 'mojo', 'remote-runner'])(
    'keeps inline bwrap args for %s backend',
    (backendType) => {
      expect(shouldUseBwrapArgsFile(backendType)).toBe(false);
    },
  );
});
