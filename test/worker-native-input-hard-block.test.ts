import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCodexAdapter } from '../src/adapters/cli/codex.js';
import { createTraexAdapter } from '../src/adapters/cli/traex.js';
import { createKimiAdapter } from '../src/adapters/cli/kimi.js';
import { canStartInjectionFlush } from '../src/core/inject-queue-policy.js';
import { decideSessionRenameSettlement } from '../src/core/session-rename-settlement.js';
import type { WriteInputContext } from '../src/adapters/cli/types.js';
import type { DaemonToWorker } from '../src/types.js';
import { codexEmptyComposerFooter, codexNativeComposerState, codexNativeFooterRows } from '../src/services/codex-terminal-session.js';
import { prepareCodexTranscriptInput } from '../src/services/codex-transcript-input.js';
import { detectCodexChoiceModal } from '../src/utils/codex-choice-modal.js';
import { traexDimSuggestionMasksDraft, traexDimSuggestionMayExist } from '../src/adapters/cli/traex-footer.js';
import { parseCapturedScreenRows } from '../src/utils/captured-screen-rows.js';
import { promptCacheKeepaliveRefusal } from '../src/core/prompt-cache-keepalive-gate.js';
import { inputForcesSerialTurn, pendingInputAllowsTypeAhead } from '../src/utils/pending-input-queue.js';
import { programStatusBlockHoldsTypeAhead } from '../src/core/program-status-gate.js';
import { CodexRunnerFreshnessInputQueue } from '../src/services/codex-runner-freshness.js';
import { settleStaleWriteContinuation } from '../src/services/submit-confirmation.js';
import { InflightInputTracker } from '../src/core/inflight-input-tracker.js';
import { classifyStuckPage, shouldHoldInputForHookReview, shouldHoldInputForStuckPage } from '../src/utils/stuck-detector.js';
import { redactStuckPageTail, stuckScreenTail } from '../src/core/stuck-page-catalog.js';
import { detectCliStartupBlocker, startupBlockerKey } from '../src/core/cli-startup-blocker.js';
import { workerSubmitHarness } from './helpers/worker-submit-harness.js';
import { loadWorkerFunction, loadWorkerMessageHandler } from './helpers/worker-function-harness.js';

const TITLE = '[BotMux·Lark] 修复登录页报错';
const COMMAND = `/rename ${TITLE}`;
const SID = '01a20c74-121d-76b2-bc30-939e1dc3d71c';
const fixture = (name: string) => readFileSync(new URL(`./fixtures/session-rename/${name}`, import.meta.url), 'utf8');
const choiceModal = readFileSync(new URL('./fixtures/codex-choice-modal/tmux-pane-tool-approval-160x30.txt', import.meta.url), 'utf8');
const traexQuestion = readFileSync(new URL('./fixtures/traex-question/traex-0.214.1-single-160x50.txt', import.meta.url), 'utf8');
const codexDialog = (title: string) => [
  '>_ OpenAI Codex', '', '  Rename thread', '', `› ${title}`, '', 'enter submit  |  esc back',
].join('\n');
const empty146 = {
  viewport: 'Previous conversation\n› Implement {feature}\n\n  gpt-5.6-sol default · ~/data',
  cursor: { x: 2, y: 1 },
};
function codexCursor(viewport: string): { x: number; y: number } {
  const rows = viewport.split(/\r?\n/);
  for (let y = rows.length - 1; y >= 0; y--) {
    if (/^\s*[›»](?!\s*\d+\.)(?:\s|$)/.test(rows[y]!)) return { x: 2, y };
  }
  return { x: 2, y: 0 };
}

function inputHarness(cliId: 'codex' | 'traex' | 'kimi', viewport: string, persistentReattach = false) {
  const h = workerSubmitHarness();
  const adapter = cliId === 'codex' ? createCodexAdapter() : cliId === 'traex' ? createTraexAdapter() : createKimiAdapter();
  const backend = {
    write: vi.fn(),
    captureInputState: () => ({ viewport, cursor: cliId === 'codex' ? codexCursor(viewport) : undefined }),
  };
  Object.assign(h.scope, {
    backend,
    cliAdapter: {
      ...adapter,
      watchSessionRename: vi.fn(() => () => false),
      writeInput: cliId === 'codex' ? vi.fn(adapter.writeInput) : vi.fn(async (
        _be: unknown,
        _content: string,
        context?: WriteInputContext,
      ) => {
        context?.submitGuard?.beforeWrite?.();
        if (context?.beforeSubmit?.() === false) return {
          submitted: false,
          submissionDisposition: 'untouched' as const,
          failureReason: 'beforeSubmit veto',
        };
        return { submitted: true };
      }),
    },
    lastInitConfig: { cliId, backendType: 'tmux', nativeSessionTitle: TITLE, promptInjection: 'none' },
    lastSpawnPersistentReattach: persistentReattach,
    captureBackendScreen: () => viewport,
    backendScreenEvidenceIsAuthoritativeForMutation: () => true,
    openingInputBoxSettled: true,
    inputBoxJudgeable: () => false,
    postTerminalInputIsBlocked: vi.fn(async () => false),
    currentCodexObservedPid: () => 12345,
    deferTurnInputCommitUntilSubmission: () => false,
    maybeQueuePostSubmitNativeSessionTitle: () => false,
    stampMojoTurnMark: vi.fn(),
    sessionRenameReattachRecoveryGeneration: -1,
    sessionRenamePhase: 'idle',
    sessionRenameSentAtMs: Date.now() - 45_000,
    sessionRenameReattachRetryTimer: null,
    sessionRenameResubmitted: false,
    sessionRenameBlockedReattachRecovery: undefined,
    webTerminalInputGeneration: 0,
    sessionRenameHoldLogged: false,
    sessionRenameHoldNoticeSent: false,
    sessionRenameHoldTimeoutLogged: false,
    sessionRenameHoldTimeoutNoticeSent: false,
    armSessionRenameIdleTimeout: vi.fn(),
    armSessionRenameReattachRecoveryRetry: vi.fn(),
    notifySessionRenameInputHeld: vi.fn(),
    notifySessionRenameInputTimeout: vi.fn(),
  });
  h.scope.sessionInputSurfaceSnapshotNow = loadWorkerFunction('sessionInputSurfaceSnapshotNow', h.scope);
  h.scope.sessionInputSurfaceNow = loadWorkerFunction('sessionInputSurfaceNow', h.scope);
  h.scope.traexDimComposerDeliveryState = loadWorkerFunction('traexDimComposerDeliveryState', h.scope);
  h.scope.sessionRenameSurfaceSnapshotNow = loadWorkerFunction('sessionRenameSurfaceSnapshotNow', h.scope);
  h.scope.sessionRenameBlockedReattachRecoveryAllowed = loadWorkerFunction('sessionRenameBlockedReattachRecoveryAllowed', h.scope);
  h.scope.sessionInputBlocksDeliveryNow = loadWorkerFunction('sessionInputBlocksDeliveryNow', h.scope);
  // The TRAE dim-ghost exemption calls a worker-local helper that reads the
  // backend's cell buffer and the pure cell predicate. Resolve the real chain
  // so extracted gate tests exercise the production wiring; a backend without
  // captureViewportCells makes the helper fail closed (returns false).
  h.scope.traexDimComposerAllowsDelivery = loadWorkerFunction('traexDimComposerAllowsDelivery', h.scope);
  h.scope.traexDimSuggestionMasksDraft = traexDimSuggestionMasksDraft;
  h.scope.traexDimSuggestionMayExist = traexDimSuggestionMayExist;
  h.scope.hasPendingInputForFlush = loadWorkerFunction('hasPendingInputForFlush', h.scope);
  h.scope.idleDetector.programStatusBlock = () => null;
  h.scope.traexQuestionBridgeActive = loadWorkerFunction('traexQuestionBridgeActive', h.scope);
  h.scope.traexQuestionBlockReported = loadWorkerFunction('traexQuestionBlockReported', h.scope);
  h.scope.traexQuestionDeliveryOwnsInput = loadWorkerFunction('traexQuestionDeliveryOwnsInput', h.scope);
  h.scope.holdNativeInputForHardBlock = loadWorkerFunction('holdNativeInputForHardBlock', h.scope);
  h.scope.armNativeInputBlockRecheck = vi.fn();
  h.scope.notifyNativeInputBlocked = vi.fn();
  Object.assign(h.scope, {
    firstWriteLivenessConfirmed: true,
    firstWriteLivenessHeld: false,
    firstWriteHeldNoticeSent: false,
    armFirstWriteLivenessRecheck: vi.fn(),
    currentBotmuxDispatchAttempt: 1,
  });
  h.scope.holdOpeningInput = loadWorkerFunction('holdOpeningInput', h.scope);
  h.scope.notifyHeldInput = loadWorkerFunction('notifyHeldInput', h.scope);
  if (persistentReattach) {
    // This fixture holds a rename dialog, never an initialized empty busy composer.
    h.scope.traexActiveEmptyComposerReady = () => false;
    h.scope.traexPersistentReattachBusyComposerFence = () => undefined;
    h.scope.traexPersistentReattachSteeringFence = loadWorkerFunction('traexPersistentReattachSteeringFence', h.scope);
    h.scope.recoverSessionRenameAfterPersistentReattach = loadWorkerFunction('recoverSessionRenameAfterPersistentReattach', h.scope);
  }
  return { ...h, backend, adapter: h.scope.cliAdapter };
}

function wireInteraction(h: ReturnType<typeof inputHarness>, viewport: string, startupReady = false) {
  Object.assign(h.scope, {
    lastAnalyzerSnapshot: viewport,
    renderer: { rawSnapshot: () => viewport, snapshot: () => ({ content: viewport }) },
    hookReviewInputHold: false,
    hookReviewInputHoldRevision: 0,
    hookReviewInputHoldNotified: false,
    hookReviewInputHoldSnapshot: '',
    hookReviewReleaseProbeTimer: null,
    hookReviewReleaseProbeSinceMs: null,
    HOOK_REVIEW_RELEASE_SETTLE_MS: 150,
    HOOK_REVIEW_RELEASE_SETTLE_CAP_MS: 2_000,
    HOOK_REVIEW_RELEASE_STALLED_PROBE_MS: 5_000,
    lastPtyActivityAtMs: 0,
    cliLifetimeNonce: 1,
    classifyStuckPage,
    shouldHoldInputForHookReview,
    shouldHoldInputForStuckPage,
    stuckScreenTail,
    redactStuckPageTail,
    detectCliStartupBlocker,
    startupBlockerKey,
    startupBlocker: null,
    reportedUntrustedWorkspaces: new Set<string>(),
    freshCliNeverReady: () => startupReady,
    isWorkflowWorker: () => false,
  });
  for (const name of [
    'adapterRendersCodexFamilyStuckPages',
    'hookReviewHoldBlocks',
    'refreshHookReviewInputHold',
    'heldInputTurnIdentity',
    'heldStuckPage',
    'notifyHookReviewInputHold',
    'hookReviewAdmissionScreen',
    'hookReviewAdmissionCapture',
    'hookReviewAdmissionShowsPage',
    'hookReviewHoldsQueuedWrite',
    'scheduleHookReviewReleaseProbe',
    'cancelHookReviewReleaseProbe',
    'shareableStuckScreenTail',
    'traexQuestionHoldsHeldInput',
    'notifyTraexQuestionInputHeld',
    'probeStartupBlocker',
    'startupUpgradeHint',
    'startupBlockerNotice',
  ]) h.scope[name] = loadWorkerFunction(name, h.scope);
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('native hard input-focus blocks across real delivery paths', () => {
  it.each([
    { name: 'TRAE native rename dialog', cliId: 'traex' as const, viewport: fixture('traex-0.216.0-rename-dialog.txt') },
    { name: 'TRAE partial rename', cliId: 'traex' as const, viewport: fixture('traex-0.216.0-rename-left-in-composer.txt').replace(COMMAND, '/rename [BotMux·Lark] 修复') },
    { name: 'TRAE collapsed paste', cliId: 'traex' as const, viewport: fixture('traex-0.216.0-rename-left-in-composer.txt').replace(COMMAND, '[Pasted Content 42 chars]') },
    { name: 'TRAE human draft', cliId: 'traex' as const, viewport: fixture('traex-0.216.0-rename-left-in-composer.txt').replace(COMMAND, 'a human draft') },
    { name: 'Codex empty rename dialog', cliId: 'codex' as const, viewport: codexDialog('') },
    { name: 'Codex titled rename dialog', cliId: 'codex' as const, viewport: codexDialog(TITLE) },
    { name: 'Codex centered confirmation', cliId: 'codex' as const, viewport: choiceModal },
  ])('$name keeps ordinary input queued with zero paste', async ({ cliId, viewport }) => {
    const h = inputHarness(cliId, viewport);
    await h.flush();
    if (cliId === 'codex') expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledOnce();
    else expect(h.scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    expect(h.scope.pendingMessages).toHaveLength(1);
    expect(h.backend.write).not.toHaveBeenCalled();
    expect(h.scope.emitTurnTerminal).not.toHaveBeenCalled();
  });

  it('Codex empty rename dialog on a PTY without input-state capture still blocks ordinary input', async () => {
    const viewport = codexDialog('');
    const h = inputHarness('codex', viewport);
    const backend = { write: vi.fn(), captureViewport: () => viewport };
    Object.assign(h.scope, { backend, captureBackendScreen: () => viewport });
    await h.flush();
    expect(h.scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    expect(h.scope.pendingMessages).toHaveLength(1);
    expect(backend.write).not.toHaveBeenCalled();
  });

  it.each([false, true])('TRAE rename dialog blocks restored input (persistent reattach: %s)', async persistent => {
    const h = inputHarness('traex', fixture('traex-0.216.0-rename-dialog.txt'), persistent);
    await h.flush();
    expect(h.scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    expect(h.scope.pendingMessages).toHaveLength(1);
    expect(h.backend.write).not.toHaveBeenCalled();
    if (persistent) expect(h.scope.sessionRenamePhase).toBe('sent');
  });

  it.each([codexDialog(''), choiceModal])('Codex dialog also blocks raw input and pending injections', async viewport => {
    const h = inputHarness('codex', viewport);
    const enqueueRaw = vi.fn();
    const sendRawCommandLineWithRecoveryFence = vi.fn(async () => {});
    Object.assign(h.scope, {
      sendRawCommandLineWithRecoveryFence,
      awaitPtyQuiescence: vi.fn(async () => {}),
      revokePromptReadiness: vi.fn(),
      finalizeRawCommandDelivery: ({ accepted }: { accepted: boolean }) => accepted,
      flushPending: vi.fn(async () => {}),
      canStartInjectionFlush: () => true,
    });
    h.scope.idleDetector.reset = vi.fn();
    h.scope.freshnessInputQueue.enqueueRaw = enqueueRaw;
    await loadWorkerFunction<(msg: Extract<DaemonToWorker, { type: 'raw_input' }>) => Promise<void>>('deliverRawInput', h.scope)({
      type: 'raw_input', content: '/status', turnId: 'om_raw',
    });
    expect(enqueueRaw).toHaveBeenCalledOnce();
    expect(sendRawCommandLineWithRecoveryFence).not.toHaveBeenCalled();
    expect(h.backend.write).not.toHaveBeenCalled();

    const pendingInjections = [{ command: '/compact', kind: 'keepalive' }];
    Object.assign(h.scope, { pendingInjections, injectionFlushing: false });
    await loadWorkerFunction<() => Promise<void>>('flushPendingInjections', h.scope)();
    expect(pendingInjections).toHaveLength(1);
    expect(sendRawCommandLineWithRecoveryFence).not.toHaveBeenCalled();
    expect(h.backend.write).not.toHaveBeenCalled();
  });

  it('does not re-evaluate a hard block while an adopt rename already owns the input', async () => {
    const h = inputHarness('traex', fixture('traex-0.216.0-rename-dialog.txt'));
    h.scope.lastInitConfig.adoptMode = true;
    h.scope.applyWorkerLaunchModel = vi.fn();
    h.scope.respawnConfigPatchFromMessage = () => ({});
    h.scope.applyRespawnConfigPatch = vi.fn();
    h.scope.sessionRenameInFlight = () => true;
    h.scope.sessionInputBlocksDeliveryNow = vi.fn(() => { throw new Error('must not be called during rename hold'); });
    Object.assign(h.scope, {
      activeTurnAuthority: { snapshot: () => undefined, identity: () => ({}) },
      inputForcesSerialTurn,
      runAdoptMessageForCapturedGeneration: vi.fn(),
    });
    h.scope.admitAdoptMessage = loadWorkerFunction('admitAdoptMessage', h.scope);
    await loadWorkerMessageHandler('message', h.scope)({ type: 'message', content: 'adopt queued', turnId: 'om_adopt' });
    expect(h.scope.pendingAdoptMessages).toHaveLength(1);
    expect(h.scope.sessionInputBlocksDeliveryNow).not.toHaveBeenCalled();
  });

  it('queues adopt input behind a native dialog and arms the shared recheck', async () => {
    const h = inputHarness('traex', fixture('traex-0.216.0-rename-dialog.txt'));
    h.scope.lastInitConfig.adoptMode = true;
    const writeDirect = vi.fn();
    Object.assign(h.scope, {
      activeTurnAuthority: { snapshot: () => undefined, identity: () => ({}) },
      inputForcesSerialTurn,
      runAdoptMessageForCapturedGeneration: writeDirect,
    });
    const admit = loadWorkerFunction<(item: any) => Promise<void>>('admitAdoptMessage', h.scope);

    await admit({ content: 'adopt blocked', turnId: 'om_adopt_blocked' });

    expect(h.scope.pendingAdoptMessages).toEqual([
      expect.objectContaining({ content: 'adopt blocked', turnId: 'om_adopt_blocked' }),
    ]);
    expect(writeDirect).not.toHaveBeenCalled();
    expect(h.backend.write).not.toHaveBeenCalled();
    expect(h.scope.armNativeInputBlockRecheck).toHaveBeenCalledOnce();
  });

  it('keeps one recheck while blocked, then re-drives ordinary and injection queues once clear', async () => {
    vi.useFakeTimers();
    const h = inputHarness('traex', fixture('traex-0.216.0-rename-dialog.txt'));
    h.scope.armNativeInputBlockRecheck = loadWorkerFunction('armNativeInputBlockRecheck', h.scope);
    h.scope.flushPending = vi.fn(async () => {});
    h.scope.flushPendingInjections = vi.fn(async () => {});
    h.scope.holdNativeInputForHardBlock();
    expect(vi.getTimerCount()).toBe(1);
    for (let i = 0; i < 3; i++) await vi.advanceTimersByTimeAsync(5_000);
    expect(vi.getTimerCount()).toBe(1);
    expect(h.scope.flushPending).not.toHaveBeenCalled();
    h.scope.sessionInputBlocksDeliveryNow = () => false;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(vi.getTimerCount()).toBe(0);
    expect(h.scope.flushPending).toHaveBeenCalledOnce();
    expect(h.scope.flushPendingInjections).toHaveBeenCalledOnce();
  });

  it('rejects dialog footers before they can impersonate an empty Codex composer', () => {
    for (const viewport of [codexDialog(''), choiceModal]) {
      expect(codexEmptyComposerFooter({ viewport, cursor: codexCursor(viewport) })).toBeUndefined();
    }
    expect(codexNativeFooterRows(['enter submit  |  esc back'])).toBeUndefined();
  });

  it('never reads a live backdrop composer as empty while a choice modal owns the screen', () => {
    // A centered overlay can leave a perfectly formed empty composer and a
    // valid native footer behind it. The modal/backdrop guard inside
    // codexEmptyComposerFooter is the only layer that rejects this shape:
    // cursor geometry and the footer band both pass on their own.
    const backdropModal = [
      'Previous conversation lines',
      '',
      '  A command needs permission to run',
      '',
      '› 1. Yes, proceed (y)',
      '  2. No, tell Codex what to do differently',
      '',
      '  Press enter to confirm or esc to cancel',
      '',
      '› ',
      '',
      '  gpt-5.6-sol default · ~/data',
    ].join('\n');
    expect(detectCodexChoiceModal(backdropModal)).toBeTruthy();
    const state = { viewport: backdropModal, cursor: { x: 2, y: 9 } };
    expect(codexEmptyComposerFooter(state, { allowCodex0146Hints: true })).toBeUndefined();
    expect(codexNativeComposerState(state, { allowCodex0146Hints: true })).not.toBe('empty');
  });

  it('keeps choice-modal input protection when the backdrop composer has the Codex 0.174 border', async () => {
    // A centered choice overlay leaves the bordered 0.174 backdrop composer
    // visible below its control footer. The modal detector's backdrop-chrome
    // allowlist must recognise the composer's single bottom border; otherwise
    // the modal is missed and the footer border strip accepts the backdrop as
    // an empty composer, letting the pre-write settle gate release the write
    // to a keyboard still owned by the choice surface.
    const rule = '─'.repeat(80);
    const borderedBackdropModal = [
      'Previous conversation lines',
      '',
      '  A command needs permission to run',
      '',
      '› 1. Yes, proceed (y)',
      '  2. No, tell Codex what to do differently',
      '',
      '  Press enter to confirm or esc to cancel',
      '',
      '› ',
      rule,
      '  gpt-5.6-sol default · ~/data',
    ].join('\n');
    const state = { viewport: borderedBackdropModal, cursor: { x: 2, y: 9 } };

    expect(detectCodexChoiceModal(borderedBackdropModal)?.kind).toBe('choice-list');
    expect(codexEmptyComposerFooter(state, { allowCodex0146Hints: true })).toBeUndefined();
    expect(codexNativeComposerState(state, { allowCodex0146Hints: true })).not.toBe('empty');
    expect(createCodexAdapter().inputBoxReady!(state as never)).toBe(false);

    vi.useFakeTimers();
    const pty = { cliPid: 4242, captureInputState: () => state } as never;
    const pending = prepareCodexTranscriptInput(pty);
    await vi.advanceTimersByTimeAsync(6_000);
    await expect(pending).resolves.toMatch(/not at an empty input box/);
  });

  it('keeps OSC-7501 approval blocks authoritative after the rename-only gate', async () => {
    const h = workerSubmitHarness();
    Object.assign(h.scope, {
      isPromptReady: false,
      pendingInputAllowsTypeAhead,
      programStatusBlockHoldsTypeAhead,
    });
    h.scope.cliAdapter.programStatusBlockedHoldsInput = true;
    h.scope.idleDetector.programStatusBlock = () => ({ kind: 'permission' });
    h.scope.programStatusBlockedHoldsTypeAhead = loadWorkerFunction('programStatusBlockedHoldsTypeAhead', h.scope);
    await h.flush();
    expect(h.scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    expect(h.scope.pendingMessages).toHaveLength(1);
  });

  it('accepts a native 0.146.1 hint for unattended keepalive writes', () => {
    expect(promptCacheKeepaliveRefusal({
      hasBackend: true, restarting: false, promptReady: true, tuiPromptOpen: false,
      bareShell: false, inputPending: false, cliId: 'codex', codexInputState: empty146,
    })).toBeUndefined();
  });

  it('does not let ordinary TRAE question-bridge capability bypass the generic hard block', async () => {
    const h = inputHarness('traex', fixture('traex-0.216.0-rename-dialog.txt'));
    expect(h.scope.traexQuestionBridgeActive()).toBe(true);
    expect(h.scope.traexQuestionDeliveryOwnsInput()).toBe(false);

    await h.flush();

    expect(h.scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    expect(h.scope.pendingMessages).toHaveLength(1);
    expect(h.scope.armNativeInputBlockRecheck).toHaveBeenCalled();
  });

  it('lets a visible TRAE question page use its dedicated hold, including adopt hard-block coverage', async () => {
    const owned = inputHarness('traex', traexQuestion);
    owned.scope.hookReviewHoldsQueuedWrite = () => true;
    await owned.flush();
    expect(owned.scope.traexQuestionDeliveryOwnsInput()).toBe(true);
    expect(owned.scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    expect(owned.scope.pendingMessages).toHaveLength(1);
    expect(owned.scope.armNativeInputBlockRecheck).not.toHaveBeenCalled();
    expect(owned.scope.notifyNativeInputBlocked).not.toHaveBeenCalled();

    // Adopted panes have no question bridge. The same page must be held by the
    // generic surface guard, never bypassed by the dedicated terminal path.
    const adopt = inputHarness('traex', traexQuestion);
    adopt.scope.lastInitConfig.adoptMode = true;
    await adopt.flush();
    expect(adopt.scope.traexQuestionBridgeActive()).toBe(false);
    expect(adopt.scope.traexQuestionDeliveryOwnsInput()).toBe(false);
    expect(adopt.scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    expect(adopt.scope.pendingMessages).toHaveLength(1);
    expect(adopt.scope.armNativeInputBlockRecheck).toHaveBeenCalled();
  });

  it('honours an OSC question edge before the page is visible without opening the generic hold', async () => {
    const h = inputHarness('traex', fixture('traex-0.216.0-renamed.txt'));
    h.scope.idleDetector.programStatusBlock = () => ({ kind: 'question' });
    h.scope.hookReviewHoldsQueuedWrite = () => true;

    await h.flush();

    expect(h.scope.traexQuestionDeliveryOwnsInput()).toBe(true);
    expect(h.scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    expect(h.scope.armNativeInputBlockRecheck).not.toHaveBeenCalled();
    expect(h.scope.pendingMessages).toHaveLength(1);
  });
  it.each(['command-line', 'injection', 'deferred-cwd', 'bare-shell', 'durable', 'rpc'] as const)(
    'does not inspect or warn about a surface before the %s lifecycle gate', async gate => {
      const viewport = fixture('traex-0.216.0-rename-dialog.txt');
      const h = inputHarness('traex', viewport);
      wireInteraction(h, viewport);
      const hook = vi.fn(h.scope.hookReviewHoldsQueuedWrite);
      const startup = vi.fn(h.scope.probeStartupBlocker);
      const surface = vi.fn(h.scope.sessionInputBlocksDeliveryNow);
      Object.assign(h.scope, {
        hookReviewHoldsQueuedWrite: hook,
        probeStartupBlocker: startup,
        sessionInputBlocksDeliveryNow: surface,
      });
      if (gate === 'command-line') h.scope.commandLineWritesPending = 1;
      if (gate === 'injection') h.scope.injectionFlushing = true;
      if (gate === 'deferred-cwd') h.scope.shouldDeferUserFlush = () => true;
      if (gate === 'bare-shell') h.scope.bareShellLaunchBlocked = true;
      if (gate === 'durable') h.scope.pendingInputMayFlush = () => false;
      if (gate === 'rpc') h.scope.rpcLifecycleFailClosedOwners = new Map([['owner', {}]]);

      await h.flush();

      expect(hook).not.toHaveBeenCalled();
      expect(startup).not.toHaveBeenCalled();
      expect(surface).not.toHaveBeenCalled();
      expect(h.scope.notifyNativeInputBlocked).not.toHaveBeenCalled();
      expect(h.scope.cliAdapter.writeInput).not.toHaveBeenCalled();
      expect(h.scope.pendingMessages).toHaveLength(1);
    },
  );

  it('does not consume Kimi resume-opening settlement while the bare-shell gate holds', async () => {
    const h = inputHarness('kimi', '› Ask Kimi');
    wireInteraction(h, '› Ask Kimi');
    h.scope.bareShellLaunchBlocked = true;
    h.scope.kimiResumeOpeningSettle = { generation: h.scope.cliSpawnGeneration };
    h.scope.kimiResumeOpeningSettleHolds = loadWorkerFunction('kimiResumeOpeningSettleHolds', h.scope);
    const settle = h.scope.kimiResumeOpeningSettle;

    await h.flush();

    expect(h.scope.kimiResumeOpeningSettle).toBe(settle);
    expect(settle.firstCheckAtMs).toBeUndefined();
    expect(h.scope.cliAdapter.writeInput).not.toHaveBeenCalled();
  });

  it('checks the injection writer mutex before inspecting a native input surface', async () => {
    const h = inputHarness('traex', fixture('traex-0.216.0-rename-dialog.txt'));
    h.scope.pendingInjections = [{ command: '/compact', kind: 'keepalive' }];
    h.scope.commandLineWritesPending = 1;
    h.scope.canStartInjectionFlush = canStartInjectionFlush;
    const surface = vi.fn(h.scope.sessionInputBlocksDeliveryNow);
    const hold = vi.fn(h.scope.holdNativeInputForHardBlock);
    h.scope.sessionInputBlocksDeliveryNow = surface;
    h.scope.holdNativeInputForHardBlock = hold;

    await loadWorkerFunction<() => Promise<void>>('flushPendingInjections', h.scope)();

    expect(surface).not.toHaveBeenCalled();
    expect(hold).not.toHaveBeenCalled();
    expect(h.scope.pendingInjections).toHaveLength(1);
  });

  it.each([
    { name: 'TRAE L0', cliId: 'traex' as const, file: 'traex-0.213.1-hooks-startup-menu.txt', adopt: false },
    { name: 'TRAE L1', cliId: 'traex' as const, file: 'traex-0.213.1-hooks-browser-l1.txt', adopt: false },
    { name: 'Codex L2 adopt', cliId: 'codex' as const, file: 'codex-0.164.0-sessionstart-detail-l2.txt', adopt: true },
  ])('keeps the actionable Hook-review card ahead of the generic hard block: $name', async ({ cliId, file, adopt }) => {
    const viewport = readFileSync(new URL(`./fixtures/stuck-pages/${file}`, import.meta.url), 'utf8');
    const h = inputHarness(cliId, viewport);
    h.scope.lastInitConfig.adoptMode = adopt;
    wireInteraction(h, viewport);

    await h.flush();

    expect(h.scope.send.mock.calls.some(([event]: [any]) => event.type === 'stuck_warning' && event.reason === 'input_held')).toBe(true);
    expect(h.scope.send.mock.calls.map(([event]: [any]) => event.message)).not.toContain('worker.native_input_surface_held');
    expect(h.scope.armNativeInputBlockRecheck).not.toHaveBeenCalled();
    expect(h.scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    expect(h.scope.pendingMessages).toHaveLength(1);
  });

  it('publishes a structured startup blocker before the generic hard block', async () => {
    const viewport = readFileSync(new URL('./fixtures/stuck-pages/traex-0.213.1-folder-trust.txt', import.meta.url), 'utf8');
    const h = inputHarness('traex', viewport);
    h.scope.lastInitConfig.workingDir = '/workspace';
    wireInteraction(h, viewport, true);

    await h.flush();

    expect(h.scope.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'user_notify', kind: 'cli_startup_blocked',
      startupBlocker: expect.objectContaining({ kind: 'folder_trust' }),
    }));
    expect(h.scope.send.mock.calls.map(([event]: [any]) => event.message)).not.toContain('worker.native_input_surface_held');
    expect(h.scope.armNativeInputBlockRecheck).not.toHaveBeenCalled();
    expect(h.scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    expect(h.scope.pendingMessages).toHaveLength(1);
  });

  it('restores a dequeued raw command at the FIFO head when a dialog refuses it', async () => {
    const h = inputHarness('codex', codexDialog(''));
    const queue = new CodexRunnerFreshnessInputQueue<any, any>(() => 'current', () => {});
    const later = { type: 'raw_input', content: '/status', turnId: 'raw-later' };
    queue.enqueueRaw(later);
    h.scope.freshnessInputQueue = queue;
    h.scope.pendingRawInputs = queue.raw;
    const head = { type: 'raw_input', content: '/compact', turnId: 'raw-head' };

    await loadWorkerFunction<(msg: any, requeueAtHead?: boolean) => Promise<void>>('deliverRawInput', h.scope)(head, true);

    expect(queue.raw).toEqual([head, later]);
    expect(h.backend.write).not.toHaveBeenCalled();
  });

  it('applies the Codex outer hard guard to adopt, raw, pending-rename and adopt-queue writes', async () => {
    for (const mode of ['adopt', 'raw', 'rename', 'adopt-queue'] as const) {
      const h = inputHarness('codex', codexDialog(''));
      if (mode === 'adopt') h.scope.lastInitConfig.adoptMode = true;
      if (mode === 'raw') h.scope.pendingRawInputs.push({ content: '/status', turnId: 'raw' });
      if (mode === 'rename') h.scope.pendingSessionRename = 'pending title';
      if (mode === 'adopt-queue') h.scope.pendingAdoptMessages.push({ content: 'adopt', turnId: 'adopt' });

      await h.flush();

      expect(h.scope.cliAdapter.writeInput, mode).not.toHaveBeenCalled();
      expect(h.scope.armNativeInputBlockRecheck, mode).toHaveBeenCalled();
      expect(h.backend.write, mode).not.toHaveBeenCalled();
    }
  });

  it('rechecks the surface at the pending-rename write edge after the outer gate', async () => {
    const idle = fixture('traex-0.216.0-renamed.txt');
    const dialog = fixture('traex-0.216.0-rename-dialog.txt');
    const h = inputHarness('traex', idle);
    h.scope.pendingMessages.splice(0);
    h.scope.pendingSessionRename = 'replacement title';
    const sendRename = vi.fn(async () => {});
    h.scope.sendRawCommandLineWithRecoveryFence = sendRename;
    let reads = 0;
    h.backend.captureInputState = () => ({ viewport: reads++ === 0 ? idle : dialog });

    await h.flush();

    expect(reads).toBeGreaterThanOrEqual(2);
    expect(sendRename).not.toHaveBeenCalled();
    expect(h.scope.pendingSessionRename).toBe('replacement title');
    expect(h.scope.sessionRenamePhase).toBe('idle');
    expect(h.scope.armNativeInputBlockRecheck).toHaveBeenCalled();
  });

  it('stops the shared recheck without another screen capture once every queue is empty', async () => {
    vi.useFakeTimers();
    const h = inputHarness('traex', fixture('traex-0.216.0-rename-dialog.txt'));
    const capture = vi.fn(h.backend.captureInputState);
    h.backend.captureInputState = capture;
    h.scope.armNativeInputBlockRecheck = loadWorkerFunction('armNativeInputBlockRecheck', h.scope);
    h.scope.holdNativeInputForHardBlock();
    expect(vi.getTimerCount()).toBe(1);

    h.scope.pendingMessages.splice(0);
    h.scope.pendingAdoptMessages.splice(0);
    h.scope.pendingRawInputs.splice(0);
    h.scope.pendingInjections.splice(0);
    h.scope.pendingSessionRename = null;
    await vi.advanceTimersByTimeAsync(5_000);

    expect(capture).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(h.scope.nativeInputBlockLogged).toBe(false);
  });
});

describe('Codex Turn 2+ untouched refusal recovery', () => {
  it('does not latch a background-only hold or spin an empty injection queue', async () => {
    const h = inputHarness('traex', fixture('traex-0.216.0-rename-dialog.txt'));
    h.scope.pendingMessages.splice(0, 1);
    h.scope.pendingSessionRename = 'background-only';
    h.scope.holdNativeInputForHardBlock();
    expect(h.scope.nativeInputBlockLogged).toBe(false);
    h.scope.pendingMessages.push({ content: 'user turn', turnId: 'turn-user' });
    h.scope.holdNativeInputForHardBlock();
    expect(h.scope.notifyNativeInputBlocked).toHaveBeenCalledOnce();
    expect(h.scope.nativeInputBlockLogged).toBe(true);

    h.scope.pendingInjections = [];
    h.scope.armNativeInputBlockRecheck.mockClear();
    await loadWorkerFunction<() => Promise<void>>('flushPendingInjections', h.scope)();
    expect(h.scope.armNativeInputBlockRecheck).not.toHaveBeenCalled();
  });

  it('re-opens the write cycle after precheck and before actual paste', async () => {
    const home = mkdtempSync(join(tmpdir(), 'botmux-before-submit-cycle-'));
    dirs.push(home);
    vi.stubEnv('CODEX_HOME', home);
    writeFileSync(join(home, 'history.jsonl'), '');
    const h = workerSubmitHarness();
    const readinessAtPaste: boolean[] = [];
    const backend = {
      cliPid: 12345,
      expectedCodexSessionId: SID,
      write: vi.fn(),
      captureInputState: () => {
        // Simulate a prompt-ready edge while the adapter is prechecking.
        h.scope.isPromptReady = true;
        return empty146;
      },
      submitBracketedPaste: vi.fn((text: string) => {
        readinessAtPaste.push(h.scope.isPromptReady);
        appendFileSync(join(home, 'history.jsonl'), `${JSON.stringify({ session_id: SID, text })}\n`);
      }),
    };
    Object.assign(h.scope, {
      backend,
      cliAdapter: createCodexAdapter(),
      lastInitConfig: { cliId: 'codex', nativeSessionTitle: TITLE, promptInjection: 'none' },
      sessionInputBlocksDeliveryNow: () => false,
      holdNativeInputForHardBlock: vi.fn(),
      inputBoxJudgeable: () => false,
      currentCodexObservedPid: () => 12345,
      stampMojoTurnMark: vi.fn(),
      deferTurnInputCommitUntilSubmission: () => false,
      maybeQueuePostSubmitNativeSessionTitle: () => false,
      acknowledgeNativeInputConsumed: vi.fn(),
      codexBridgeFallbackActive: () => false,
    });
    h.scope.beginCliWriteCycle = vi.fn(() => { h.scope.isPromptReady = false; });
    await h.flush();
    expect(readinessAtPaste).toEqual([false]);
    expect(h.scope.beginCliWriteCycle.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it.each([
    { label: 'ordinary input', token: undefined },
    { label: 'queued activation', token: 'activation-token' },
  ])('fences beforeSubmit and retains $label when the real adapter precheck crosses a generation', async ({ token }) => {
    const home = mkdtempSync(join(tmpdir(), 'botmux-before-submit-stale-'));
    dirs.push(home);
    vi.stubEnv('CODEX_HOME', home);
    writeFileSync(join(home, 'history.jsonl'), '');
    const h = inputHarness('codex', empty146.viewport);
    const item = {
      turnId: 'stale-turn', content: 'ordinary payload',
      ...(token ? { queuedActivationToken: token } : {}),
    };
    h.scope.pendingMessages.splice(0, h.scope.pendingMessages.length, item);
    const tracker = new InflightInputTracker();
    const onWrite = vi.spyOn(tracker, 'onWrite');
    h.scope.inflightInputs = tracker;
    Object.assign(h.backend, {
      cliPid: 12345,
      expectedCodexSessionId: SID,
      submitBracketedPaste: vi.fn(),
      captureInputState: () => {
        // The real adapter is now inside its asynchronous precheck. A replacement
        // generation must win before prepareNormalWrite or any paste can run.
        h.scope.cliSpawnGeneration++;
        return empty146;
      },
    });
    h.scope.beginCliWriteCycle = vi.fn(() => { h.scope.isPromptReady = false; });
    const staleSettlement = vi.fn(settleStaleWriteContinuation);
    h.scope.settleStaleWriteContinuation = staleSettlement;

    await h.flush();

    expect(h.backend.submitBracketedPaste).not.toHaveBeenCalled();
    expect(h.backend.write).not.toHaveBeenCalled();
    // One flush-level cycle and one per-item cycle are expected; a third would
    // prove the stale beforeSubmit callback began committing the old write.
    expect(h.scope.beginCliWriteCycle).toHaveBeenCalledTimes(2);
    expect(onWrite).not.toHaveBeenCalled();
    expect(h.scope.codexBridgeQueue.peek()).toEqual([]);
    expect(h.scope.durableTurnInFlight).not.toBe(true);
    expect(h.scope.pendingMessages).toHaveLength(1);
    expect(h.scope.pendingMessages[0]).toBe(item);
    tracker.onCliExit();
    expect(tracker.takeCarryOver()).toEqual([]);
    expect(staleSettlement).not.toHaveBeenCalled();
    expect(h.scope.emitTurnTerminal).not.toHaveBeenCalled();
    expect(h.scope.send.mock.calls.filter(([event]: [any]) => event.type === 'queued_activation_submitted')).toEqual([]);
  });

  it('retains the entire FIFO with zero paste/failure, then submits each item after recovery', async () => {
    const home = mkdtempSync(join(tmpdir(), 'botmux-turn2-untouched-'));
    dirs.push(home);
    vi.stubEnv('CODEX_HOME', home);
    const historyPath = join(home, 'history.jsonl');
    writeFileSync(historyPath, '');
    let state = { viewport: codexDialog(''), cursor: { x: 2, y: 4 } };
    const submissions: string[] = [];
    const backend = {
      cliPid: 12345,
      expectedCodexSessionId: SID,
      write: vi.fn(),
      captureInputState: () => state,
      submitBracketedPaste: vi.fn((text: string) => {
        submissions.push(text);
        appendFileSync(historyPath, `${JSON.stringify({ session_id: SID, text })}\n`);
        state = empty146;
      }),
    };
    const h = workerSubmitHarness();
    h.scope.pendingMessages.splice(0, 1,
      { turnId: 'turn-1', content: 'first queued message' },
      { turnId: 'turn-2', content: 'second queued message' },
    );
    Object.assign(h.scope, {
      backend,
      cliAdapter: createCodexAdapter(),
      lastInitConfig: { cliId: 'codex', nativeSessionTitle: TITLE, promptInjection: 'none' },
      openingInputBoxSettled: true,
      inputBoxJudgeable: () => false,
    postTerminalInputIsBlocked: vi.fn(async () => false),
      firstWriteLivenessConfirmed: true,
      firstWriteLivenessHeld: false,
      firstWriteHeldNoticeSent: false,
      armFirstWriteLivenessRecheck: vi.fn(),
      codexBridgeFallbackActive: () => false,
      acknowledgeNativeInputConsumed: vi.fn(),
      currentBotmuxDispatchAttempt: 1,
      currentCodexObservedPid: () => 12345,
      stampMojoTurnMark: vi.fn(),
      deferTurnInputCommitUntilSubmission: () => false,
      maybeQueuePostSubmitNativeSessionTitle: () => false,
      dropFailedBridgeMark: vi.fn(),
      sessionInputBlocksDeliveryNow: () => false,
      holdNativeInputForHardBlock: vi.fn(), // dialog appears after the outer screen check
    });
    h.scope.holdOpeningInput = loadWorkerFunction('holdOpeningInput', h.scope);
    h.scope.notifyHeldInput = loadWorkerFunction('notifyHeldInput', h.scope);

    await h.flush();
    expect(submissions).toEqual([]);
    expect(backend.write).not.toHaveBeenCalled();
    expect(h.scope.pendingMessages.map(item => item.turnId)).toEqual(['turn-1', 'turn-2']);
    expect(h.scope.openingInputBoxSettled).toBe(false);
    expect(h.scope.armFirstWriteLivenessRecheck).not.toHaveBeenCalled();
    expect(h.scope.send.mock.calls.map(([event]) => event.message)).not.toContain('worker.submit_impossible');

    state = empty146;
    await h.flush();
    await h.flush();
    expect(submissions).toEqual(['first queued message', 'second queued message']);
    expect(h.scope.pendingMessages).toHaveLength(0);
    expect(h.scope.send.mock.calls.map(([event]) => event.message)).not.toContain('worker.submit_impossible');
  });

  it('does not commit durable, bridge, type-ahead or activation state before a precheck refusal', async () => {
    const home = mkdtempSync(join(tmpdir(), 'botmux-durable-untouched-'));
    dirs.push(home);
    vi.stubEnv('CODEX_HOME', home);
    writeFileSync(join(home, 'history.jsonl'), '');
    const state = { viewport: codexDialog(''), cursor: { x: 2, y: 4 } };
    const backend = {
      cliPid: 12345,
      expectedCodexSessionId: SID,
      write: vi.fn(),
      captureInputState: () => state,
      submitBracketedPaste: vi.fn(),
    };
    const h = workerSubmitHarness();
    h.scope.pendingMessages.splice(0, 1, {
      turnId: 'turn-durable', dispatchAttempt: 1, queuedActivationToken: 'qa-durable', content: 'blocked',
    });
    Object.assign(h.scope, {
      backend,
      cliAdapter: createCodexAdapter(),
      lastInitConfig: { cliId: 'codex', nativeSessionTitle: TITLE, promptInjection: 'none' },
      durableTurnInFlight: false,
      queuedTypeAheadTurns: [],
      openingInputBoxSettled: true,
      inputBoxJudgeable: () => false,
      firstWriteLivenessConfirmed: true,
      firstWriteLivenessHeld: false,
      firstWriteHeldNoticeSent: false,
      armFirstWriteLivenessRecheck: vi.fn(),
      currentCodexObservedPid: () => 12345,
      stampMojoTurnMark: vi.fn(),
      deferTurnInputCommitUntilSubmission: () => false,
      maybeQueuePostSubmitNativeSessionTitle: () => false,
      acknowledgeQueuedActivation: vi.fn(),
      dropFailedBridgeMark: vi.fn(),
      sessionInputBlocksDeliveryNow: () => false,
      holdNativeInputForHardBlock: vi.fn(),
    });
    h.scope.holdOpeningInput = loadWorkerFunction('holdOpeningInput', h.scope);
    h.scope.notifyHeldInput = loadWorkerFunction('notifyHeldInput', h.scope);
    h.scope.inflightInputs.onWrite = vi.fn();

    await h.flush();
    expect(h.scope.pendingMessages).toHaveLength(1);
    expect(backend.submitBracketedPaste).not.toHaveBeenCalled();
    expect(h.scope.durableTurnInFlight).toBe(false);
    expect(h.scope.inflightInputs.onWrite).not.toHaveBeenCalled();
    expect(h.queue.hasPendingTurn('turn-durable')).toBe(false);
    expect(h.scope.queuedTypeAheadTurns).toEqual([]);
    expect(h.scope.send.mock.calls.map(([event]) => event.type)).not.toContain('type_ahead_queued');
    expect(h.scope.send.mock.calls.map(([event]) => event.type)).not.toContain('queued_activation_submitted');
    expect(h.scope.acknowledgeQueuedActivation).not.toHaveBeenCalled();
  });
});

describe('TraeX queue-owned untouched vetoes', () => {
  it('keeps a durable attempt unsettled and queued through a Web-generation veto, then submits it once', async () => {
    vi.useFakeTimers();
    try {
      const h = inputHarness('traex', '❯ Ask TRAE CLI to do anything');
      const item = {
        turnId: 'delivery', dispatchAttempt: 1, queuedActivationToken: 'qa-durable', content: 'durable first input',
      };
      h.scope.pendingMessages.splice(0, 1, item);
      Object.assign(h.scope, {
        awaitingFirstPrompt: false,
        isPromptReady: true,
        traexNativeStartupInputPending: false,
        traexFirstInputAdmissionPending: true,
        traexFirstSubmitConfirmed: false,
        traexNativeStartupInputIsPending: () => false,
        webTerminalInputGeneration: 0,
        webTerminalInputGenerationAtSpawn: 0,
        sessionInputBlocksDeliveryNow: () => false,
        holdNativeInputForHardBlock: vi.fn(),
        emitTurnTerminal: vi.fn(),
        acknowledgeQueuedActivation: vi.fn(),
        dropFailedBridgeMark: vi.fn(),
        durableTurnInFlight: false,
      });
      h.scope.inflightInputs.onWrite = vi.fn();
      const submitted: string[] = [];
      let veto = true;
      h.scope.cliAdapter.writeInput = vi.fn(async (
        _be: unknown,
        content: string,
        context?: WriteInputContext,
      ) => {
        if (veto) {
          h.scope.webTerminalInputGeneration += 1;
          expect(context?.beforeSubmit?.()).toBe(false);
          return {
            submitted: false,
            submissionDisposition: 'untouched' as const,
            failureReason: 'beforeSubmit veto',
          };
        }
        expect(context?.beforeSubmit?.()).not.toBe(false);
        submitted.push(content);
        return { submitted: true };
      });

      await h.flush();
      expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledOnce();
      expect(h.scope.pendingMessages).toEqual([item]);
      expect(h.scope.durableTurnInFlight).toBe(false);
      expect(h.scope.inflightInputs.onWrite).not.toHaveBeenCalled();
      expect(h.scope.acknowledgeQueuedActivation).not.toHaveBeenCalled();
      expect(h.scope.emitTurnTerminal).not.toHaveBeenCalled();
      expect(h.scope.holdNativeInputForHardBlock).not.toHaveBeenCalled();
      expect(h.scope.send.mock.calls.filter(([event]: [any]) =>
        event.type === 'user_notify' || event.type === 'turn_input_rejected')).toEqual([]);

      vi.clearAllTimers();
      veto = false;
      await h.flush();
      expect(submitted).toEqual(['durable first input']);
      expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(2);
      expect(h.scope.pendingMessages).toEqual([]);
      expect(h.scope.acknowledgeQueuedActivation).toHaveBeenCalledOnce();
      expect(h.scope.inflightInputs.onWrite).toHaveBeenCalledOnce();
      expect(h.scope.emitTurnTerminal).not.toHaveBeenCalled();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });
  it('treats a durable picker refusal as held and untouched, never as a failed attempt', async () => {
    const h = inputHarness('traex', '❯ Ask TRAE CLI to do anything');
    const item = { turnId: 'delivery', dispatchAttempt: 1, queuedActivationToken: 'qa-picker', content: 'durable picker input' };
    h.scope.pendingMessages.splice(0, 1, item);
    Object.assign(h.scope, {
      awaitingFirstPrompt: false,
      isPromptReady: true,
      traexNativeStartupInputPending: false,
      traexFirstInputAdmissionPending: false,
      traexNativeStartupInputIsPending: () => false,
      sessionInputBlocksDeliveryNow: () => false,
      holdNativeInputForHardBlock: vi.fn(),
      emitTurnTerminal: vi.fn(),
      acknowledgeQueuedActivation: vi.fn(),
      dropFailedBridgeMark: vi.fn(),
      durableTurnInFlight: false,
    });
    h.scope.inflightInputs.onWrite = vi.fn();
    const submitted: string[] = [];
    let refuse = true;
    h.scope.cliAdapter.writeInput = vi.fn(async (
      _be: unknown,
      content: string,
      context?: WriteInputContext,
    ) => {
      if (refuse) return {
        submitted: false,
        submissionDisposition: 'untouched' as const,
        failureReason: 'picker still owns input',
      };
      expect(context?.beforeSubmit?.()).not.toBe(false);
      submitted.push(content);
      return { submitted: true };
    });

    await h.flush();
    expect(h.scope.pendingMessages).toEqual([item]);
    expect(h.scope.emitTurnTerminal).not.toHaveBeenCalled();
    expect(h.scope.holdNativeInputForHardBlock).toHaveBeenCalledWith('picker still owns input');
    expect(h.scope.acknowledgeQueuedActivation).not.toHaveBeenCalled();
    expect(h.scope.inflightInputs.onWrite).not.toHaveBeenCalled();

    refuse = false;
    await h.flush();
    expect(submitted).toEqual(['durable picker input']);
    expect(h.scope.pendingMessages).toEqual([]);
    expect(h.scope.acknowledgeQueuedActivation).toHaveBeenCalledOnce();
    expect(h.scope.inflightInputs.onWrite).toHaveBeenCalledOnce();
    expect(h.scope.emitTurnTerminal).not.toHaveBeenCalled();
  });
});

describe('TRAE native hint text still needs empty-composer evidence', () => {
  const hint = 'Find and fix a bug in @filename';
  const prompt = `❯ ${hint}`;
  const pending = fixture('traex-0.216.0-renamed.txt')
    .replace('Context 100% left', 'Context pending');
  const ordinary = fixture('traex-0.216.0-renamed.txt');
  const promptY = pending.split('\n').findIndex(row => row === prompt);
  const dim = pending.replace(prompt, `❯ \x1b[2m${hint}\x1b[0m`);
  const mixed = pending.replace(prompt, `❯ \x1b[2mFind\x1b[0m${hint.slice(4)}`);

  it('keeps a hint-shaped real draft blocked when its cursor is after the text', () => {
    const h = inputHarness('traex', pending);
    const captureViewportCells = vi.fn(() => parseCapturedScreenRows(pending));
    Object.assign(h.backend, {
      captureInputState: () => ({ viewport: pending, cursor: { x: 2 + hint.length, y: promptY } }),
      captureViewportCells,
    });
    expect(h.scope.sessionInputBlocksDeliveryNow()).toBe(true);
    expect(captureViewportCells).toHaveBeenCalledOnce();
  });

  it.each([
    ['all-dim placeholder', dim, false],
    ['normal-intensity real draft', pending, true],
    ['partially accepted real draft', mixed, true],
  ])('uses SGR evidence without cursor evidence: %s', (_name, cells, blocked) => {
    const h = inputHarness('traex', pending);
    Object.assign(h.backend, {
      captureInputState: () => ({ viewport: pending }),
      captureViewportCells: () => parseCapturedScreenRows(cells),
    });
    expect(h.scope.sessionInputBlocksDeliveryNow()).toBe(blocked);
  });

  it('keeps a normal-intensity pending draft blocked after Home returns the cursor to the prompt', () => {
    const h = inputHarness('traex', pending);
    Object.assign(h.backend, {
      captureInputState: () => ({ viewport: pending, cursor: { x: 2, y: promptY } }),
      captureViewportCells: () => parseCapturedScreenRows(pending),
    });
    expect(h.scope.sessionInputBlocksDeliveryNow()).toBe(true);
  });

  it('keeps pending blocked when the style capture itself fails', () => {
    const h = inputHarness('traex', pending);
    Object.assign(h.backend, {
      captureInputState: () => ({ viewport: pending, cursor: { x: 2, y: promptY } }),
      captureViewportCells: () => { throw new Error('capture failed'); },
    });
    expect(h.scope.sessionInputBlocksDeliveryNow()).toBe(true);
  });

  it('preserves a non-dim native placeholder for an existing percentage footer', () => {
    const h = inputHarness('traex', ordinary);
    const captureViewportCells = vi.fn(() => parseCapturedScreenRows(ordinary));
    Object.assign(h.backend, {
      captureInputState: () => ({ viewport: ordinary, cursor: { x: 2, y: promptY } }),
      captureViewportCells,
    });
    expect(h.scope.sessionInputBlocksDeliveryNow()).toBe(false);
    expect(captureViewportCells).not.toHaveBeenCalled();
  });
});

describe('TRAE dim ghost suggestion opens the hard delivery gate', () => {
  const suggestion = 'Push the branch and watch CI';
  const plainComposer = fixture('traex-0.216.0-rename-left-in-composer.txt')
    .replace(`❯ ${COMMAND}`, `❯ ${suggestion}`);
  const dimAnsi = plainComposer.replace(
    `❯ ${suggestion}`,
    `❯ \x1b[2m${suggestion}\x1b[0m`,
  );
  const mixedAnsi = plainComposer.replace(
    `❯ ${suggestion}`,
    `❯ \x1b[2mPush\x1b[0m the branch and watch CI`,
  );
  const cursorAnsi = plainComposer.replace(
    `❯ ${suggestion}`,
    `❯ \x1b[7mP\x1b[27m\x1b[2mush the branch and watch CI\x1b[0m`,
  );

  function gateHarness(cellCapture: string | null) {
    const h = inputHarness('traex', plainComposer);
    if (cellCapture !== null) {
      Object.assign(h.backend, { captureViewportCells: () => parseCapturedScreenRows(cellCapture) });
    }
    return h;
  }

  it('opens the gate for an all-dim suggestion, including the inverse cursor cell', () => {
    expect(gateHarness(dimAnsi).scope.sessionInputBlocksDeliveryNow()).toBe(false);
    expect(gateHarness(cursorAnsi).scope.sessionInputBlocksDeliveryNow()).toBe(false);
  });

  it('keeps the gate closed for normal-intensity or partially dim drafts', () => {
    expect(gateHarness(plainComposer).scope.sessionInputBlocksDeliveryNow()).toBe(true);
    expect(gateHarness(mixedAnsi).scope.sessionInputBlocksDeliveryNow()).toBe(true);
  });

  it('fails closed when the backend cannot provide viewport cells', () => {
    expect(inputHarness('traex', plainComposer).scope.sessionInputBlocksDeliveryNow()).toBe(true);
  });

  it('limits the dim exemption to the traex cli id', () => {
    const h = gateHarness(dimAnsi);
    h.scope.lastInitConfig.cliId = 'codex';
    expect(h.scope.sessionInputBlocksDeliveryNow()).toBe(true);
  });

  it('flushes the queued message through a dim ghost composer instead of holding it', async () => {
    const h = gateHarness(dimAnsi);
    await h.flush();
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledOnce();
    expect(h.scope.pendingMessages).toHaveLength(0);
    expect(h.backend.write).not.toHaveBeenCalled();
  });

  it('fails closed when Tab accepts the ghost between the two helper captures (same text, dim to normal)', () => {
    // Accepting a ghost suggestion with Tab keeps the exact text and only
    // changes the cell style dim -> normal. The helper takes two separate
    // backend snapshots; model the Tab landing in the gap by serving the
    // FIRST helper capture as stale dim cells and the SECOND as fresh normal
    // cells (the plain text is identical on both reads). Reading cells first
    // lets the stale dim snapshot decide and wrongly opens the gate; reading
    // plain first and cells last makes the fresh normal cells decide and hold.
    const h = inputHarness('traex', plainComposer);
    let captureOrder = 0;
    const raceBackend = {
      write: vi.fn(),
      captureInputState: vi.fn(() => {
        captureOrder += 1;
        return { viewport: plainComposer, cursor: undefined };
      }),
      captureViewportCells: vi.fn(() => {
        const n = captureOrder;
        captureOrder += 1;
        return parseCapturedScreenRows(n === 0 ? dimAnsi : plainComposer);
      }),
    };
    Object.assign(h.scope, { backend: raceBackend });
    expect(h.scope.traexDimComposerAllowsDelivery()).toBe(false);
  });

  it('upgrades a dim ghost to settled in the rename surface snapshot for settlement and reattach', () => {
    // The delivery gate already exempts the ghost, but settleSessionRename and
    // recoverSessionRenameAfterPersistentReattach consume this surface verdict
    // directly; the plain classifier alone still calls the dynamic suggestion
    // blocked. The style-aware seam must upgrade only the all-dim ghost.
    const ghost = gateHarness(dimAnsi);
    ghost.scope.sessionRenameCommand = COMMAND;
    expect(ghost.scope.sessionRenameSurfaceSnapshotNow()?.surface).toBe('settled');

    const cursor = gateHarness(cursorAnsi);
    cursor.scope.sessionRenameCommand = COMMAND;
    expect(cursor.scope.sessionRenameSurfaceSnapshotNow()?.surface).toBe('settled');

    const plain = gateHarness(plainComposer);
    plain.scope.sessionRenameCommand = COMMAND;
    expect(plain.scope.sessionRenameSurfaceSnapshotNow()?.surface).toBe('blocked');

    const mixed = gateHarness(mixedAnsi);
    mixed.scope.sessionRenameCommand = COMMAND;
    expect(mixed.scope.sessionRenameSurfaceSnapshotNow()?.surface).toBe('blocked');
  });

  it('uses the same plain-text capture for the ghost verdict and R3 fingerprint', () => {
    const h = inputHarness('traex', plainComposer);
    const captureInputState = vi.fn(() => ({ viewport: plainComposer, cursor: undefined }));
    Object.assign(h.backend, {
      captureInputState,
      captureViewportCells: () => parseCapturedScreenRows(dimAnsi),
    });
    h.scope.sessionRenameCommand = COMMAND;

    expect(h.scope.sessionRenameSurfaceSnapshotNow()).toEqual({
      surface: 'settled', fingerprint: plainComposer,
    });
    // The ghost check must not pair a second text read with the first snapshot.
    expect(captureInputState).toHaveBeenCalledOnce();
  });

  it.each([false, true])('retries transient missing cells and later releases a ghost for ready=%s reattach', ready => {
    const h = inputHarness('traex', plainComposer, true);
    let cellCapture: string | null = null;
    Object.assign(h.backend, {
      captureViewportCells: () => cellCapture === null ? null : parseCapturedScreenRows(cellCapture),
    });
    Object.assign(h.scope, {
      isPromptReady: ready, reattachOpenTurnGate: !ready,
      armSessionRenameReattachRecoveryRetry: vi.fn(),
    });

    expect(h.scope.recoverSessionRenameAfterPersistentReattach()).toBe(true);
    expect(h.scope.sessionRenamePhase).toBe('idle');
    expect(h.scope.sessionRenameBlockedReattachRecovery).toBeUndefined();
    expect(h.scope.armSessionRenameReattachRecoveryRetry).toHaveBeenCalledOnce();

    cellCapture = dimAnsi;
    expect(h.scope.recoverSessionRenameAfterPersistentReattach()).toBe(false);
    expect(h.scope.sessionRenamePhase).toBe('idle');
    expect(h.scope.sessionRenameBlockedReattachRecovery).toBeUndefined();
    expect(h.scope.sessionInputBlocksDeliveryNow()).toBe(false);
    expect(h.scope.armSessionRenameIdleTimeout).not.toHaveBeenCalled();
  });

  it.each([false, true])('arms only after missing cells resolve to a real draft for ready=%s reattach', ready => {
    const h = inputHarness('traex', plainComposer, true);
    let cellCapture: string | null = null;
    Object.assign(h.backend, {
      captureViewportCells: () => cellCapture === null ? null : parseCapturedScreenRows(cellCapture),
    });
    Object.assign(h.scope, {
      isPromptReady: ready, reattachOpenTurnGate: !ready,
      armSessionRenameReattachRecoveryRetry: vi.fn(),
    });

    expect(h.scope.recoverSessionRenameAfterPersistentReattach()).toBe(true);
    expect(h.scope.sessionRenameBlockedReattachRecovery).toBeUndefined();

    cellCapture = mixedAnsi;
    expect(h.scope.recoverSessionRenameAfterPersistentReattach()).toBe(true);
    expect(h.scope.sessionRenamePhase).toBe('sent');
    expect(h.scope.sessionRenamePreserveReattachReadiness).toBe(!ready);
    expect(h.scope.sessionRenameBlockedReattachRecovery).toMatchObject({
      webInputGeneration: 0, surfaceFingerprint: plainComposer,
    });
    expect(h.scope.armSessionRenameIdleTimeout).toHaveBeenCalledOnce();
  });

  it('keeps an ordinary in-flight rename blocked while style evidence is unavailable', () => {
    const h = gateHarness(null);
    Object.assign(h.scope, {
      sessionRenamePhase: 'sent',
      sessionRenameCommand: COMMAND,
      sessionRenameSentAtMs: Date.now(),
      sessionRenameRecorded: () => true,
      sessionRenameHistoricalRecorded: undefined,
      sessionRenameResubmitted: false,
      sessionRenameIdleTimer: null,
      sessionRenameReattachRetryTimer: null,
      decideSessionRenameSettlement,
    });
    h.scope.forceClearSessionRenameInFlight = loadWorkerFunction('forceClearSessionRenameInFlight', h.scope);
    h.scope.settleSessionRename = loadWorkerFunction('settleSessionRename', h.scope);

    h.scope.settleSessionRename('timer');

    expect(h.scope.sessionRenamePhase).toBe('sent');
    expect(h.scope.armSessionRenameIdleTimeout).toHaveBeenCalled();
    expect(h.scope.cliAdapter.writeInput).not.toHaveBeenCalled();
  });

  it('limits the rename-surface dim upgrade to the traex cli id', () => {
    // Same boundary as sessionInputBlocksDeliveryNow: the style predicate is
    // TRAE-composer-specific, so another cli id keeps the plain classifier
    // verdict even when the cell buffer carries all-dim glyphs.
    const h = gateHarness(dimAnsi);
    h.scope.sessionRenameCommand = COMMAND;
    h.scope.lastInitConfig.cliId = 'codex';
    expect(h.scope.sessionRenameSurfaceSnapshotNow()?.surface).toBe('blocked');
  });

  it('keeps a dim paste chip blocked at the rename surface even when cells are dim', () => {
    const chip = '[Pasted Content 12 chars]';
    const chipScreen = fixture('traex-0.216.0-rename-left-in-composer.txt')
      .replace(`❯ ${COMMAND}`, `❯ ${chip}`);
    const dimChip = chipScreen.replace(`❯ ${chip}`, `❯ \x1b[2m${chip}\x1b[0m`);
    const h = inputHarness('traex', chipScreen);
    Object.assign(h.backend, { captureViewportCells: () => parseCapturedScreenRows(dimChip) });
    h.scope.sessionRenameCommand = COMMAND;
    expect(h.scope.sessionRenameSurfaceSnapshotNow()?.surface).toBe('blocked');
  });

  it('releases and flushes an in-flight rename with a durable receipt on a dim ghost screen', async () => {
    const h = gateHarness(dimAnsi);
    Object.assign(h.scope, {
      sessionRenamePhase: 'sent',
      sessionRenameCommand: COMMAND,
      sessionRenameSentAtMs: Date.now(),
      sessionRenameRecorded: () => true,
      sessionRenameHistoricalRecorded: undefined,
      sessionRenameResubmitted: false,
      sessionRenameIdleTimer: null,
      sessionRenameReattachRetryTimer: null,
      decideSessionRenameSettlement,
    });
    h.scope.forceClearSessionRenameInFlight = loadWorkerFunction('forceClearSessionRenameInFlight', h.scope);
    h.scope.settleSessionRename = loadWorkerFunction('settleSessionRename', h.scope);

    h.scope.settleSessionRename('timer');

    expect(h.scope.sessionRenamePhase).toBe('idle');
    await vi.waitFor(() => expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledOnce());
    expect(h.scope.pendingMessages).toHaveLength(0);
  });

  it('keeps an in-flight rename held on a normal-intensity draft even with a durable receipt', () => {
    const h = gateHarness(plainComposer);
    Object.assign(h.scope, {
      sessionRenamePhase: 'sent',
      sessionRenameCommand: COMMAND,
      sessionRenameSentAtMs: Date.now(),
      sessionRenameRecorded: () => true,
      sessionRenameHistoricalRecorded: undefined,
      sessionRenameResubmitted: false,
      sessionRenameIdleTimer: null,
      sessionRenameReattachRetryTimer: null,
      decideSessionRenameSettlement,
    });
    h.scope.forceClearSessionRenameInFlight = loadWorkerFunction('forceClearSessionRenameInFlight', h.scope);
    h.scope.settleSessionRename = loadWorkerFunction('settleSessionRename', h.scope);

    h.scope.settleSessionRename('timer');

    expect(h.scope.sessionRenamePhase).toBe('sent');
    expect(h.scope.armSessionRenameIdleTimeout).toHaveBeenCalled();
    expect(h.scope.cliAdapter.writeInput).not.toHaveBeenCalled();
  });

  it('does not enter blocked-rename recovery for persistent reattach on a dim ghost', () => {
    const h = inputHarness('traex', plainComposer, true);
    Object.assign(h.backend, { captureViewportCells: () => parseCapturedScreenRows(dimAnsi) });
    h.scope.reattachOpenTurnGate = false;

    const recovered = h.scope.recoverSessionRenameAfterPersistentReattach();

    expect(recovered).toBe(false);
    expect(h.scope.sessionRenamePhase).toBe('idle');
    expect(h.scope.armSessionRenameIdleTimeout).not.toHaveBeenCalled();
  });

  it('still enters blocked-rename recovery for persistent reattach on a normal-intensity draft', () => {
    const h = inputHarness('traex', plainComposer, true);
    Object.assign(h.backend, { captureViewportCells: () => parseCapturedScreenRows(plainComposer) });
    h.scope.reattachOpenTurnGate = false;

    const recovered = h.scope.recoverSessionRenameAfterPersistentReattach();

    expect(recovered).toBe(true);
    expect(h.scope.sessionRenamePhase).toBe('sent');
    expect(h.scope.armSessionRenameIdleTimeout).toHaveBeenCalledOnce();
  });
});
