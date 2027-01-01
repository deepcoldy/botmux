import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadWorkerFunction, loadWorkerMessageHandler } from './helpers/worker-function-harness.js';
import { workerSubmitHarness } from './helpers/worker-submit-harness.js';
import { PromptSuggestionPublisher } from '../src/utils/prompt-suggestion-publisher.js';
import { cliAdapterBindsOwnershipPid } from '../src/adapters/cli/ownership-pid.js';
import { detectCliStartupBlocker, startupBlockerKey } from '../src/core/cli-startup-blocker.js';
import {
  ANTIGRAVITY_STARTUP_AUTH_RETRY_BACKOFF_MS,
  AntigravityStartupAuthRetryController,
  captureAntigravityStartupAuthLogBaseline,
  classifyAntigravityStartupAuthLog,
  readAntigravityStartupAuthLogSegment,
} from '../src/services/antigravity-startup-auth-recovery.js';
import { buildBotmuxLarkNativeSessionTitle } from '../src/core/session-title.js';
import { createTraexAdapter } from '../src/adapters/cli/traex.js';
import { createOpenCode2Adapter, openCode2ComposerHasDraft } from '../src/adapters/cli/opencode2.js';
import { decideFirstWriteLiveness } from '../src/utils/input-gate.js';
import { TerminalRenderer } from '../src/utils/terminal-renderer.js';
import { pendingInputAllowsTypeAhead } from '../src/utils/pending-input-queue.js';
import { traexRestoredComposerReady } from '../src/adapters/cli/traex-footer.js';
import { shouldFenceTraexStartupInput } from '../src/core/traex-startup-input.js';
import type { WorkerToDaemon } from '../src/types.js';

const tempDirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('worker source selection', () => {
  it('honors a cwd selected after harness import, including the import.meta rewrite', () => {
    const root = mkdtempSync(join(tmpdir(), 'worker-source-root-'));
    tempDirs.push(root);
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src/worker.ts'), `
      function mutationMarker() { throw new Error('MUTATION_ROOT_WAS_READ'); }
      function sourceUrl() { return import.meta.url; }
    `);
    const previous = process.cwd();
    try {
      process.chdir(root);
      expect(loadWorkerFunction('mutationMarker', {})).toThrow('MUTATION_ROOT_WAS_READ');
      const expected = pathToFileURL(join(process.cwd(), 'src/worker.ts')).href;
      expect(loadWorkerFunction<() => string>('sourceUrl', {})()).toBe(expected);
    } finally {
      process.chdir(previous);
    }
  });
});

describe('native work during initial prompt admission', () => {
  function start(options: { cli?: string; authoritative?: boolean; busy?: boolean; screen?: string; argv?: boolean } = {}) {
    vi.useFakeTimers();
    let screen = options.screen ?? 'Running command first';
    let changed = true;
    let snapshots = 0;
    const messages: Array<Record<string, unknown>> = [];
    const scope: Record<string, unknown> = {
      renderCols: 160, renderRows: 40,
      TerminalRenderer: class {
        rawSnapshot() { return screen; }
        snapshot() { snapshots++; const result = { content: screen, changed }; changed = false; return result; }
      },
      awaitingFirstPrompt: true, isPromptReady: false,
      backend: {}, cliSpawnGeneration: 1,
      lastInitConfig: { cliId: options.cli ?? 'antigravity', cliSessionId: 'native-resumed' },
      lastSpawnEffectiveCliSessionId: undefined, sessionId: 'startup-session',
      cliAdapter: { busyPattern: /Running command/, isSessionBusy: () => options.busy ?? true },
      backendScreenEvidenceIsAuthoritativeForMutation: () => options.authoritative ?? true,
      busyProbeRegion: (text: string) => text,
      inspectAidenCodexUpdateDialogOnScreen() {}, observeTraexAutoModelCapacity() {},
      spawnArgvNeedsWorkingSeed: options.argv ?? false,
      projectedRuntimeScreenStatus: () => 'working',
      currentBotmuxTurnId: 'existing-turn', currentBotmuxDispatchAttempt: undefined,
      send: (message: Record<string, unknown>) => messages.push(message), log() {},
      SCREEN_UPDATE_INTERVAL_MS: 100, setInterval,
      PromptSuggestionPublisher,
    };
    loadWorkerFunction<() => void>('startScreenUpdates', scope)();
    return { scope, messages, snapshots: () => snapshots, nextFrame(text: string) { screen = text; changed = true; } };
  }

  it('publishes current and changing work frames while keeping the prompt gate closed', () => {
    const run = start();
    vi.advanceTimersByTime(100);
    expect(run.messages).toEqual([expect.objectContaining({ type: 'screen_update', status: 'working', content: 'Running command first' })]);
    vi.advanceTimersByTime(100);
    expect(run.messages).toHaveLength(1);
    run.nextFrame('Running command second');
    vi.advanceTimersByTime(100);
    expect(run.messages).toHaveLength(2);
    expect(run.messages[1]?.content).toBe('Running command second');
    run.nextFrame('> empty composer');
    vi.advanceTimersByTime(100);
    expect(run.messages).toHaveLength(2);
    expect(run.scope.awaitingFirstPrompt).toBe(true);
    expect(run.scope.isPromptReady).toBe(false);
    expect(run.messages.every(message => message.type === 'screen_update')).toBe(true);
  });

  it.each([
    { authoritative: false }, { busy: false }, { screen: 'Starting up' },
    { screen: '> empty composer' }, { cli: 'claude-code' },
  ])('does not infer native work without both authoritative live and native evidence: %j', options => {
    const run = start(options);
    vi.advanceTimersByTime(300);
    expect(run.messages).toEqual([]);
    expect(run.scope.awaitingFirstPrompt).toBe(true);
  });

  it('retains the existing single initial publication for argv-delivered prompts', () => {
    const run = start({ cli: 'grok', argv: true, screen: 'model response' });
    vi.advanceTimersByTime(100);
    run.nextFrame('another response');
    vi.advanceTimersByTime(100);
    expect(run.messages).toHaveLength(1);
    expect(run.messages[0]?.status).toBe('working');
    expect(run.snapshots()).toBe(1);
  });
});

describe('worker close fence for bridge fallback & managed CLI pid/cwd binding', () => {
  function closeFenceHarness() {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-close-fence-'));
    tempDirs.push(dir);
    const markerPath = join(dir, 'bridge-send-markers.jsonl');
    writeFileSync(markerPath, `${JSON.stringify({ sentAtMs: 1_700_000_000_000 })}\nnot json\n`);
    const ipc = vi.fn();
    const scope: Record<string, unknown> = {
      closeRequested: false,
      bridgeMarkerPath: () => markerPath,
      existsSync,
      readFileSync,
      log: vi.fn(),
      workerIpcPayload: (msg: unknown) => msg,
      isWorkflowWorker: () => false,
      workflowFinalOutputSent: false,
      process: { send: ipc },
    };
    const readSendMarkers = loadWorkerFunction<() => unknown[]>('readSendMarkers', scope);
    const send = loadWorkerFunction<(msg: { type: string }) => void>('send', scope);
    return { scope, ipc, readSendMarkers, send };
  }

  it('reads explicit send markers and forwards final_output while the session is open', () => {
    const h = closeFenceHarness();
    expect(h.readSendMarkers()).toEqual([{ sentAtMs: 1_700_000_000_000 }]);
    h.send({ type: 'final_output' });
    expect(h.ipc).toHaveBeenCalledWith({ type: 'final_output' });
  });

  it('reports no markers and drops only final_output once close was requested', () => {
    const h = closeFenceHarness();
    h.scope.closeRequested = true;
    expect(h.readSendMarkers()).toEqual([]);
    h.send({ type: 'final_output' });
    expect(h.ipc).not.toHaveBeenCalled();
    h.send({ type: 'session_close_ready' });
    expect(h.ipc).toHaveBeenCalledWith({ type: 'session_close_ready' });
  });

  it('binds the managed pid for reasonix, whose session lookup is per-process', () => {
    expect(cliAdapterBindsOwnershipPid('reasonix', undefined)).toBe(true);
    expect(cliAdapterBindsOwnershipPid('pi', undefined)).toBe(false);
  });
});

describe('worker startup blocker IPC', () => {
  function blockerHarness(opts: { workflow?: boolean; alreadyExplained?: boolean } = {}) {
    const messages: WorkerToDaemon[] = [];
    const scope = {
      backend: {}, lastInitConfig: { workingDir: '/workspace', backendType: 'tmux' },
      freshCliNeverReady: () => true,
      isRemoteBackendType: () => false,
      backendScreenEvidenceIsAuthoritativeForMutation: () => true,
      captureBackendScreen: () => readFileSync(join(process.cwd(), 'test/fixtures/startup-blockers/grok-1.0.67-folder-trust.txt'), 'utf8'),
      detectCliStartupBlocker, startupBlockerKey,
      startupBlocker: null, cliSpawnGeneration: 1,
      reportedUntrustedWorkspaces: new Set(opts.alreadyExplained ? ['/root/ec-apply-access'] : []),
      cliName: () => 'Grok', log: () => {},
      startupBlockerNotice: () => 'workspace needs trust', currentBotmuxTurnId: 'turn',
      send: (event: WorkerToDaemon) => messages.push(event),
      isWorkflowWorker: () => opts.workflow === true,
    };
    return { messages, probe: loadWorkerFunction<(source: string) => unknown>('probeStartupBlocker', scope) };
  }

  it('publishes the matched blocker once per CLI generation as a structured notice', () => {
    const { probe, messages } = blockerHarness();
    probe('first-prompt');
    probe('ready-fallback');
    expect(messages).toEqual([expect.objectContaining({ type: 'user_notify', kind: 'cli_startup_blocked',
      message: 'workspace needs trust',
      startupBlocker: { kind: 'folder_trust', rule: 'grok-folder-trust', folder: '/root/ec-apply-access' } })]);
  });

  it('still tells a workflow pool when the chat notice was already explained at spawn', () => {
    const { probe, messages } = blockerHarness({ workflow: true, alreadyExplained: true });
    probe('first-prompt');
    expect(messages).toEqual([expect.objectContaining({ kind: 'cli_startup_blocked',
      startupBlocker: { kind: 'folder_trust', rule: 'grok-folder-trust', folder: '/root/ec-apply-access' } })]);
  });

  it('keeps an already-explained chat notice deduplicated', () => {
    const { probe, messages } = blockerHarness({ alreadyExplained: true });
    probe('first-prompt');
    expect(messages).toEqual([]);
  });

  function antigravityAuthHarness(
    logLines: string[],
    cfgOverrides: Record<string, unknown> = {},
  ) {
    vi.useFakeTimers();
    const dir = mkdtempSync(join(tmpdir(), 'botmux-agy-startup-auth-'));
    tempDirs.push(dir);
    const logPath = join(dir, 'session.log');
    writeFileSync(logPath, '');
    const baseline = captureAntigravityStartupAuthLogBaseline(logPath);
    writeFileSync(logPath, `${logLines.join('\n')}\n`, { flag: 'a' });
    const messages: WorkerToDaemon[] = [];
    const logs: string[] = [];
    const restarts: Array<{ reason: string; opts: Record<string, unknown> }> = [];
    const scope: Record<string, unknown> = {
      backend: {},
      lastInitConfig: { cliId: 'antigravity', workingDir: '/workspace', backendType: 'tmux', ...cfgOverrides },
      freshCliNeverReady: () => true,
      isRemoteBackendType: () => false,
      backendScreenEvidenceIsAuthoritativeForMutation: () => true,
      captureBackendScreen: () => readFileSync(join(process.cwd(), 'test/fixtures/startup-blockers/antigravity-1.6.6-login.txt'), 'utf8'),
      detectCliStartupBlocker, startupBlockerKey,
      startupBlocker: null, cliSpawnGeneration: 1,
      reportedUntrustedWorkspaces: new Set<string>(),
      cliName: () => 'Antigravity',
      log: (message: string) => logs.push(message),
      startupBlockerNotice: () => 'sign in required',
      currentBotmuxTurnId: 'turn',
      send: (event: WorkerToDaemon) => messages.push(event),
      isWorkflowWorker: () => false,
      closeRequested: false,
      cliRestartInProgress: false,
      antigravityStartupAuthRetry: new AntigravityStartupAuthRetryController(),
      antigravityStartupAuthLogBaseline: baseline,
      antigravityStartupAuthRetryTimer: undefined,
      antigravityStartupAuthRetryTimerGeneration: -1,
      readAntigravityStartupAuthLogSegment,
      classifyAntigravityStartupAuthLog,
      restartCliProcess: (reason: string, opts: Record<string, unknown>) => {
        restarts.push({ reason, opts });
        return Promise.resolve();
      },
    };
    const maybeRetry = loadWorkerFunction<(source: string) => boolean>('maybeRetryAntigravityStartupAuth', scope);
    scope.maybeRetryAntigravityStartupAuth = maybeRetry;
    const probe = loadWorkerFunction<(source: string) => unknown>('probeStartupBlocker', scope);
    return { probe, messages, logs, restarts, scope, logPath };
  }

  it('schedules a backoff restart for an antigravity login page caused by a transient network auth error', () => {
    const h = antigravityAuthHarness([
      'I1230 18:12:55.317871     440 keyring.go:60] keyringAuth: loaded unified token (scopeSet=consumer), expiry=2026-12-23 22:52:00.425355662 +0800 CST expired=true',
      'W1230 18:13:00.337392     440 browser.go:402] token refresh failed due to network error: Post "https://oauth2.googleapis.com/token": EOF',
    ]);
    h.probe('First prompt timeout');
    // No login notice while the transient retry is pending.
    expect(h.messages).toEqual([]);
    expect(h.logs.some(line => line.includes(`${ANTIGRAVITY_STARTUP_AUTH_RETRY_BACKOFF_MS[0]}ms`))).toBe(true);
    vi.advanceTimersByTime(ANTIGRAVITY_STARTUP_AUTH_RETRY_BACKOFF_MS[0]!);
    expect(h.restarts).toEqual([{
      reason: 'antigravity startup auth transient network failure',
      opts: {
        immediate: true,
        preservePending: true,
        preserveUnwrittenInputsOnFailure: true,
        skipRestartBudget: true,
      },
    }]);
  });

  it('stops retrying at the cap and surfaces the antigravity login blocker', () => {
    const transient = [
      'I1230 18:12:55.317871     440 keyring.go:60] keyringAuth: loaded unified token (scopeSet=consumer), expiry=2026-12-23 22:52:00.425355662 +0800 CST expired=true',
      'W1230 18:13:00.337392     440 browser.go:402] token refresh failed due to network error: Post "https://oauth2.googleapis.com/token": EOF',
    ];
    const h = antigravityAuthHarness(transient);
    const nextLaunch = () => {
      h.scope.cliSpawnGeneration = (h.scope.cliSpawnGeneration as number) + 1;
      h.scope.antigravityStartupAuthLogBaseline = captureAntigravityStartupAuthLogBaseline(h.logPath);
      writeFileSync(h.logPath, `${transient.join('\n')}\n`, { flag: 'a' });
    };
    h.probe('First prompt timeout');
    vi.advanceTimersByTime(1_500);
    expect(h.restarts).toHaveLength(1);
    nextLaunch();
    h.probe('First prompt timeout');
    vi.advanceTimersByTime(3_000);
    expect(h.restarts).toHaveLength(2);
    nextLaunch();
    h.probe('First prompt timeout');
    expect(h.messages).toEqual([expect.objectContaining({
      type: 'user_notify',
      kind: 'cli_startup_blocked',
      startupBlocker: { kind: 'login', rule: 'antigravity-login' },
    })]);
    vi.advanceTimersByTime(10_000);
    expect(h.restarts).toHaveLength(2);
  });

  it('does not restart when the spawn generation moved on before backoff fired', () => {
    const h = antigravityAuthHarness([
      'I1230 18:12:55.317871     440 keyring.go:60] keyringAuth: loaded unified token (scopeSet=consumer), expiry=2026-12-23 22:52:00.425355662 +0800 CST expired=true',
      'W1230 18:13:00.337392     440 browser.go:402] token refresh failed due to network error: Post "https://oauth2.googleapis.com/token": EOF',
    ]);
    h.probe('First prompt timeout');
    // Another restart lineage took over while the backoff timer was pending.
    h.scope.cliSpawnGeneration = 2;
    vi.advanceTimersByTime(1_500);
    expect(h.restarts).toEqual([]);
  });

  it('does not restart when teardown/restart is already in progress at fire time', () => {
    const h = antigravityAuthHarness([
      'I1230 18:12:55.317871     440 keyring.go:60] keyringAuth: loaded unified token (scopeSet=consumer), expiry=2026-12-23 22:52:00.425355662 +0800 CST expired=true',
      'W1230 18:13:00.337392     440 browser.go:402] token refresh failed due to network error: Post "https://oauth2.googleapis.com/token": EOF',
    ]);
    h.probe('First prompt timeout');
    h.scope.cliRestartInProgress = true;
    vi.advanceTimersByTime(1_500);
    expect(h.restarts).toEqual([]);
  });

  it('cancels the backoff restart when interactive OAuth starts before the timer fires', () => {
    const oauthStarted = [
      'I1230 18:12:55.317871     440 keyring.go:60] keyringAuth: loaded unified token (scopeSet=consumer), expiry=2026-12-23 22:52:00.425355662 +0800 CST expired=true',
      'W1230 18:13:00.337392     440 browser.go:402] token refresh failed due to network error: Post "https://oauth2.googleapis.com/token": EOF',
      'I1229 15:56:26.446361   10948 unified_auth.go:66] Starting unified Google OAuth authentication flow',
    ];
    const h = antigravityAuthHarness(oauthStarted.slice(0, 2));
    h.probe('First prompt timeout');
    // The user starts the interactive login during the backoff window.
    writeFileSync(h.logPath, `${oauthStarted[2]}\n`, { flag: 'a' });
    vi.advanceTimersByTime(ANTIGRAVITY_STARTUP_AUTH_RETRY_BACKOFF_MS[0]!);
    expect(h.restarts).toEqual([]);
    // The terminal verdict latches and the normal login notice surfaces.
    h.probe('First prompt timeout');
    expect(h.messages).toEqual([expect.objectContaining({
      type: 'user_notify',
      kind: 'cli_startup_blocked',
      startupBlocker: { kind: 'login', rule: 'antigravity-login' },
    })]);
  });

  it('cancels the backoff restart when the login screen disappears before firing', () => {
    const h = antigravityAuthHarness([
      'I1230 18:12:55.317871     440 keyring.go:60] keyringAuth: loaded unified token (scopeSet=consumer), expiry=2026-12-23 22:52:00.425355662 +0800 CST expired=true',
      'W1230 18:13:00.337392     440 browser.go:402] token refresh failed due to network error: Post "https://oauth2.googleapis.com/token": EOF',
    ]);
    h.probe('First prompt timeout');
    h.scope.captureBackendScreen = () => 'CLI is ready';
    vi.advanceTimersByTime(ANTIGRAVITY_STARTUP_AUTH_RETRY_BACKOFF_MS[0]!);
    expect(h.restarts).toEqual([]);
  });

  it('does not arm auth recovery for a shared agy server client', () => {
    const h = antigravityAuthHarness([
      'I1230 18:12:55.317871     440 keyring.go:60] keyringAuth: loaded unified token (scopeSet=consumer), expiry=2026-12-23 22:52:00.425355662 +0800 CST expired=true',
      'W1230 18:13:00.337392     440 browser.go:402] token refresh failed due to network error: Post "https://oauth2.googleapis.com/token": EOF',
    ], { sharedServer: { transport: 'agy-connect' } });
    h.probe('First prompt timeout');
    expect(h.restarts).toEqual([]);
    expect(h.messages).toEqual([expect.objectContaining({
      type: 'user_notify',
      kind: 'cli_startup_blocked',
      startupBlocker: { kind: 'login', rule: 'antigravity-login' },
    })]);
    vi.advanceTimersByTime(10_000);
    expect(h.restarts).toEqual([]);
  });

  it('settles the pending generation when a restart is rejected without a spawn bump', async () => {
    const h = antigravityAuthHarness([
      'I1230 18:12:55.317871     440 keyring.go:60] keyringAuth: loaded unified token (scopeSet=consumer), expiry=2026-12-23 22:52:00.425355662 +0800 CST expired=true',
      'W1230 18:13:00.337392     440 browser.go:402] token refresh failed due to network error: Post "https://oauth2.googleapis.com/token": EOF',
    ]);
    // Stand-in for restartCliProcess's shared-adopt early return: it resolves
    // without bumping cliSpawnGeneration.
    h.scope.restartCliProcess = (reason: string, opts: Record<string, unknown>) => {
      h.restarts.push({ reason, opts });
      return Promise.resolve();
    };
    h.probe('First prompt timeout');
    await vi.advanceTimersByTimeAsync(ANTIGRAVITY_STARTUP_AUTH_RETRY_BACKOFF_MS[0]!);
    expect(h.restarts).toHaveLength(1);
    // A later probe must re-evaluate instead of staying hold_scheduled forever.
    h.probe('First prompt timeout');
    vi.advanceTimersByTime(ANTIGRAVITY_STARTUP_AUTH_RETRY_BACKOFF_MS[1]!);
    expect(h.restarts).toHaveLength(2);
  });

  it('shows the antigravity login blocker without retrying on invalid_grant', () => {
    const h = antigravityAuthHarness([
      'I1230 18:12:55.317871     440 keyring.go:60] keyringAuth: loaded unified token (scopeSet=consumer), expiry=2026-12-23 22:52:00.425355662 +0800 CST expired=true',
      'W1230 18:13:00.337392     440 browser.go:402] token refresh failed: invalid_grant',
    ]);
    h.probe('First prompt timeout');
    expect(h.messages).toEqual([expect.objectContaining({
      type: 'user_notify',
      kind: 'cli_startup_blocked',
      startupBlocker: { kind: 'login', rule: 'antigravity-login' },
    })]);
    vi.advanceTimersByTime(10_000);
    expect(h.restarts).toEqual([]);
  });
});

describe('native semantic title notifications', () => {
  function titleHarness(semanticCore: string | undefined) {
    const send = vi.fn();
    const generate = vi.fn(async () => semanticCore);
    const apply = vi.fn(async () => true);
    const scope: Record<string, unknown> = {
      lastInitConfig: { cliId: 'codex', nativeSessionTitle: '[BotMux·Lark] 原始标题', nativeSessionTitlePrompt: '原始标题', model: 'configured-model' },
      nativeSessionTitleAppliedThreadId: undefined,
      nativeSessionTitleSyncInFlight: undefined,
      nativeSessionTitleRevision: 1,
      nativeSessionTitleCurrentGenerationResume: false,
      nativeSessionTitleSyncAbortControllers: new Set(),
      applyCodexNativeSessionTitle: apply,
      generateCodexAppThreadTitle: generate,
      buildBotmuxLarkNativeSessionTitle,
      codexNativeTitleEnv: () => ({}),
      createCliAdapterSync: () => ({ resolvedBin: 'codex' }),
      registerNativeTitleForceClose: vi.fn(),
      log: vi.fn(), send,
    };
    const sync = loadWorkerFunction<(threadId: string) => Promise<void>>('syncFreshCodexNativeSessionTitle', scope);
    return { sync, send, generate, apply };
  }

  it.each(['原始标题', '模型生成的新标题'])('publishes successful generation even when the title is unchanged: %s', async core => {
    const h = titleHarness(core);
    await h.sync('thread-id');
    expect(h.generate).toHaveBeenCalledTimes(1);
    expect(h.generate).toHaveBeenCalledWith(expect.objectContaining({ model: 'configured-model' }));
    expect(h.send).toHaveBeenCalledExactlyOnceWith({ type: 'native_session_title_generated', title: `[BotMux·Lark] ${core}` });
  });

  it('does not publish the fallback as a generated title when generation fails', async () => {
    const h = titleHarness(undefined);
    await h.sync('thread-id');
    expect(h.send).not.toHaveBeenCalled();
    expect(h.apply).toHaveBeenCalledTimes(1);
  });
});

describe('opening input settle and first-write liveness gates', () => {
  it.each([
    { footer: 'commands', modal: true },
    { footer: 'ctrl+p commands', modal: true },
    { footer: 'ctrl+k commands', modal: false },
  ])('rechecks a serial OpenCode 2 input with "$footer" and modal=$modal', async ({ footer, modal }) => {
    vi.useFakeTimers();
    const { scope, flush } = workerSubmitHarness();
    const dialog = `What's new in 2.5.1       esc\n        ${footer}\n        ok enter`;
    const lateDialog = footer === 'ctrl+p commands';
    let viewport = lateDialog ? 'loading' : modal ? dialog : footer;
    const writeInput = vi.fn(async () => ({ submitted: true }));
    Object.assign(scope, {
      cliAdapter: { ...createOpenCode2Adapter('/bin/true'), writeInput },
      lastInitConfig: { cliId: 'opencode2' }, cliName: () => 'OpenCode 2',
      renderer: { rawSnapshot: () => 'ctrl+p commands', markNewTurn: vi.fn() },
      backend: { captureViewport: () => viewport }, firstWriteCaptureAtMs: 0, FIRST_WRITE_CAPTURE_INTERVAL_MS: 1_000,
      runtimePtyInputPolicy: () => ({ supportsTypeAhead: false, allowBackToBackWrites: true }),
      pendingInputAllowsTypeAhead, decideFirstWriteLiveness, detectCliStartupBlocker, openCode2ComposerHasDraft,
      scheduleBusyPatternIdleProbe: vi.fn(),
      beginCliWriteCycle: () => { scope.isPromptReady = false; },
      firstWriteSpawnedAtMs: Date.now() - scope.FIRST_PROMPT_HARD_TIMEOUT_MS + 300, firstWriteLivenessConfirmed: false,
      FIRST_WRITE_LIVENESS_POLL_MS: 100, FIRST_WRITE_HELD_POLL_MS: 500,
      lastPtyOutputAtMs: Date.now() - 1, READY_FLUSH_SETTLE_MS: 100,
    });
    for (const name of [
      'firstWriteScreen', 'firstWriteMayProceed', 'armFirstWriteLivenessRecheck', 'stopFirstWriteLivenessRecheck',
      'inputBoxJudgeable', 'adapterInputBoxReady', 'notifyFirstWriteHeldPastHardCap', 'notifyHeldInput',
    ]) scope[name] = loadWorkerFunction(name, scope);

    await flush();
    expect(writeInput).not.toHaveBeenCalled();
    if (lateDialog) {
      // 临近硬超时时弹窗盖住首帧，上一帧的终端缓存应立即失效。
      await vi.advanceTimersByTimeAsync(150);
      viewport = dialog;
      scope.lastPtyOutputAtMs = Date.now();
    }
    await vi.advanceTimersByTimeAsync(1_500);
    if (modal) {
      // 超时后另一次 flush 也不能绕过当前屏幕检查。
      await flush();
      expect(writeInput).not.toHaveBeenCalled();
      expect(scope.pendingMessages).toHaveLength(1);
      expect(scope.send.mock.calls.filter(([m]: WorkerToDaemon[]) => m.type === 'user_notify')).toHaveLength(1);
      // 关闭弹窗后有人正在编辑，只有清空草稿后才能提交，不再发第二次 idle。
      const composer = (text: string) => `┃\n┃  ${text}\n┃\n┃  Build auto · Model\n╹▀▀▀▀▀▀▀▀\nctrl+p commands`;
      viewport = composer('manual draft');
      await vi.advanceTimersByTimeAsync(1_500);
      expect(writeInput).not.toHaveBeenCalled();
      viewport = composer('Ask anything… "Fix a TODO in the codebase"');
      await vi.advanceTimersByTimeAsync(1_500);
    }
    expect(writeInput).toHaveBeenCalledTimes(1);
    expect(scope.pendingMessages).toHaveLength(0);
  });

  it('rechecks the OpenCode 2 screen after startup commands before the first user write', async () => {
    vi.useFakeTimers();
    const { scope, flush } = workerSubmitHarness();
    const dialog = `What's new in 2.5.1       esc\n        ok  enter`;
    let viewport = 'ctrl+p commands';
    const writeInput = vi.fn(async () => ({ submitted: true }));
    const armRecheck = vi.fn();
    Object.assign(scope, {
      cliAdapter: { ...createOpenCode2Adapter('/bin/true'), writeInput },
      lastInitConfig: { cliId: 'opencode2' }, cliName: () => 'OpenCode 2',
      renderer: { rawSnapshot: () => viewport, markNewTurn: vi.fn() },
      backend: { captureViewport: () => viewport },
      firstWriteCaptureAtMs: 0, FIRST_WRITE_CAPTURE_INTERVAL_MS: 1_000,
      runtimePtyInputPolicy: () => ({ supportsTypeAhead: false, allowBackToBackWrites: true }),
      pendingInputAllowsTypeAhead, decideFirstWriteLiveness, detectCliStartupBlocker, openCode2ComposerHasDraft,
      beginCliWriteCycle: () => { scope.isPromptReady = false; },
      firstWriteLivenessConfirmed: true, firstWriteLivenessHeld: false,
      hasRunStartupCommands: false,
      runStartupCommands: vi.fn(async () => { viewport = dialog; return true; }),
      runInitialNativeRename: vi.fn(async () => {}),
      armFirstWriteLivenessRecheck: armRecheck,
    });
    scope.firstWriteScreen = loadWorkerFunction('firstWriteScreen', scope);

    await flush();

    expect(writeInput).not.toHaveBeenCalled();
    expect(scope.pendingMessages).toHaveLength(1);
    expect(scope.firstWriteLivenessConfirmed).toBe(false);
    expect(armRecheck).toHaveBeenCalledTimes(1);
  });

  it('uses a format-preserving PTY renderer snapshot for the OpenCode 2 width check', async () => {
    const cols = 67;
    const clipped = `${' '.repeat(23)}┃  Ask anything… "Fix a TODO in the codebase`;
    const rows = ['other output', `${' '.repeat(23)}┃`, clipped, `${' '.repeat(23)}┃`,
      `${' '.repeat(23)}┃  Build · Muse`, `╹${'▀'.repeat(cols - 1)}`, 'ctrl+p commands'];
    const renderer = new TerminalRenderer(cols, rows.length + 2);
    renderer.write(rows.map(r => r.padEnd(cols, ' ')).join('\r\n'));
    await renderer.writeAndFlush('');

    const { scope } = workerSubmitHarness();
    Object.assign(scope, {
      cliAdapter: { ...createOpenCode2Adapter('/bin/true') },
      lastInitConfig: { cliId: 'opencode2' },
      renderer,
      // PTY has no backend capture viewport; the renderer snapshot is authoritative.
      backend: {},
      renderCols: cols,
      backendScreenEvidenceIsAuthoritativeForMutation: () => false,
      detectCliStartupBlocker, openCode2ComposerHasDraft,
    });
    const screen = loadWorkerFunction<() => { blocked?: boolean }>('firstWriteScreen', scope)();
    expect(screen.blocked).toBeFalsy();

    // A wide-screen unclosed quote is a real draft and must still block.
    const wideCols = 120;
    const draftLine = `${' '.repeat(23)}┃  Ask anything… "please review this`;
    const wideRows = ['x', `${' '.repeat(23)}┃`, draftLine, `${' '.repeat(23)}┃`,
      `${' '.repeat(23)}┃  Plan · m`, `╹${'▀'.repeat(wideCols - 1)}`, 'ctrl+p commands'];
    const wideRenderer = new TerminalRenderer(wideCols, wideRows.length + 2);
    wideRenderer.write(wideRows.map(r => r.padEnd(wideCols, ' ')).join('\r\n'));
    await wideRenderer.writeAndFlush('');
    scope.renderer = wideRenderer;
    scope.renderCols = wideCols;
    const wideScreen = loadWorkerFunction<() => { blocked?: boolean }>('firstWriteScreen', scope)();
    expect(wideScreen.blocked).toBe(true);
  });

  it('replaces the first-write recheck on synchronous flush re-entry instead of multiplying timers', async () => {
    vi.useFakeTimers();
    const scope: Record<string, any> = {
      firstWriteLivenessTimer: null,
      backend: {}, cliSpawnGeneration: 3,
      firstWriteLivenessConfirmed: false,
      firstWriteLivenessHeld: true,
      firstWriteHeldNoticeSent: true,
      pendingMessages: [],
      hasPendingInputForFlush: () => true,
      hasRunStartupCommands: true,
      FIRST_PROMPT_HARD_TIMEOUT_MS: 90_000,
      firstWriteSpawnedAtMs: Date.now() - 90_000,
      FIRST_WRITE_LIVENESS_POLL_MS: 250,
      FIRST_WRITE_HELD_POLL_MS: 250,
      adapterInputBoxReady: () => undefined,
      firstWriteScreen: () => ({ viewport: '', promptVisible: false }),
      notifyFirstWriteHeldPastHardCap: vi.fn(),
      log: vi.fn(),
    };
    scope.flushPending = vi.fn(() => scope.holdOpeningInput('blocked'));
    scope.holdOpeningInput = loadWorkerFunction('holdOpeningInput', scope);
    scope.armFirstWriteLivenessRecheck = loadWorkerFunction('armFirstWriteLivenessRecheck', scope);
    scope.armFirstWriteLivenessRecheck();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(vi.getTimerCount()).toBeLessThanOrEqual(1);
    expect(scope.flushPending.mock.calls.length).toBeGreaterThan(1);
  });

  it.each([
    { settled: false, flushing: false, queued: true },
    { settled: true, flushing: false, queued: false },
    { settled: true, flushing: true, queued: true },
  ])('a passthrough preserves opening-settle and active-writer gates (settled: $settled, flushing: $flushing)', async ({ settled, flushing, queued }) => {
    const enqueueRaw = vi.fn();
    const deliverRawInput = vi.fn(async () => {});
    const scope: Record<string, unknown> = {
      unattendedRawInputRefusal: () => undefined, discardDeploymentContinuation: () => {}, log: () => {},
      hookReviewAdmissionScreen: () => '', refreshHookReviewInputHold: () => {}, hookReviewInputHold: false,
      firstWriteLivenessConfirmed: true, openingInputBoxSettled: settled,
      pendingMessages: [{ turnId: 'om_opening', content: 'opening' }],
      startupCommandsInProgress: false, startupCommandAckHold: null, nativeSessionForkPending: () => false,
      cliRestartInProgress: false, rawInputRestartGate: null, sessionRenameInFlight: () => false,
      shouldHoldCodexRunnerInput: () => false, codexRunnerFreshness: undefined, injectionFlushing: false,
      shouldDeferUserFlush: () => false, pendingInjections: [], bareShellCheckInProgress: false,
      bareShellLaunchBlocked: false, lastInitConfig: { cliId: 'codex' }, isFlushing: flushing,
      codexModelMigrationHoldsRawInput: () => false, currentBotmuxTurnId: undefined,
      freshnessInputQueue: { enqueueRaw }, deliverRawInput, flushPending: vi.fn(async () => {}),
    };
    const msg = { type: 'raw_input', content: '/status', turnId: 'om_status' };
    await loadWorkerMessageHandler('raw_input', scope)(msg);
    expect(enqueueRaw.mock.calls).toEqual(queued ? [[msg]] : []);
    expect(deliverRawInput.mock.calls).toEqual(queued ? [] : [[msg]]);
  });

  it.each([false, true])('dequeues the opening after its input box settles only on the same CLI (replaced: %s)', async replaced => {
    const h = workerSubmitHarness();
    const settleInputBox = vi.fn(async () => {
      if (replaced) {
        h.scope.backend = {};
        h.scope.cliSpawnGeneration += 1;
      }
      return undefined;
    });
    Object.assign(h.scope.cliAdapter, { settleInputBox });
    Object.assign(h.scope, { openingInputBoxSettled: false, inputBoxJudgeable: () => true, holdOpeningInput: vi.fn() });
    await h.flush();
    expect(settleInputBox).toHaveBeenCalledOnce();
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(replaced ? 0 : 1);
    expect(h.scope.pendingMessages).toHaveLength(replaced ? 1 : 0);
    expect(h.scope.openingInputBoxSettled).toBe(!replaced);
    expect(h.scope.holdOpeningInput).not.toHaveBeenCalled();
  });

  it.each([true, false])('a first write held past the hard cap keeps a slow re-check and one notice only while input is queued (queued: %s)', async queued => {
    vi.useFakeTimers();
    const scope: Record<string, any> = {
      firstWriteLivenessTimer: null, backend: {}, cliSpawnGeneration: 3, firstWriteLivenessConfirmed: false,
      hasPendingInputForFlush: () => queued, hasRunStartupCommands: true,
      FIRST_PROMPT_HARD_TIMEOUT_MS: 90_000, firstWriteSpawnedAtMs: Date.now() - 90_000,
      FIRST_WRITE_LIVENESS_POLL_MS: 250, FIRST_WRITE_HELD_POLL_MS: 5_000,
      adapterInputBoxReady: vi.fn(() => false), notifyFirstWriteHeldPastHardCap: vi.fn(), flushPending: vi.fn(),
    };
    loadWorkerFunction<() => void>('armFirstWriteLivenessRecheck', scope)();
    await vi.advanceTimersByTimeAsync(250);
    expect(scope.notifyFirstWriteHeldPastHardCap).toHaveBeenCalledTimes(queued ? 1 : 0);
    await vi.advanceTimersByTimeAsync(4_900);
    expect(scope.adapterInputBoxReady).toHaveBeenCalledTimes(queued ? 1 : 0);
    await vi.advanceTimersByTimeAsync(200);
    expect(scope.adapterInputBoxReady).toHaveBeenCalledTimes(queued ? 2 : 0);
    expect(scope.firstWriteLivenessTimer === null).toBe(!queued);
    expect(scope.flushPending).not.toHaveBeenCalled();
  });
});

describe('worker adopt target validation on spawnCliBody', () => {
  function spawnHarness() {
    const reachedManaged = vi.fn(() => { throw new Error('MANAGED_PREFLIGHT_REACHED'); });
    const noop = () => {};
    const scope: Record<string, unknown> = {
      followBotTraeHome: noop,
      protectedHttpEgressCliSupportError: () => undefined,
      protectedMcpRedactedEnvKeys: () => [],
      codexRpcEngine: null,
      networkPolicySupportError: () => undefined,
      networkProxyLaunchError: async () => undefined,
      cliSpawnGeneration: 0,
      resetCodexModelMigrationState: noop,
      backgroundTaskTracker: { reset: noop },
      dirname, join, homedir, tmpdir,
      ensureSessionTempDir: () => tmpdir(),
      pinSessionMcpGatewaySocketRoot: noop,
      applySessionTempEnv: noop,
      submitFailureChains: new Map(),
      inputDeliveryEvidence: new Map(),
      queuedActivationReceipts: new Map(),
      forceClearSessionRenameInFlight: noop,
      shouldEnableProgramStatus: () => false,
      cliAdapter: null,
      retiredTurnIds: new Set(),
      lstatSync: () => { throw new Error('absent'); },
      deviceCredentialIsolationMarkerPath: () => '/fenced-marker',
      DEVICE_AUTHORITY_DIRECTORY: 'device',
      DEVICE_CREDENTIAL_FILE: 'credential',
      protectedMcpHomePaths: () => [],
      credentialIsolationRequired: () => false,
      inflightInputs: { takeCarryOver: () => [] },
      validateCliLaunchModeConfig: reachedManaged,
      // The extracted spawn path routes launch env through botInjectedEnv after
      // the env-scrub refactor; these validation tests only need a pass-through.
      botInjectedEnv: (env?: Record<string, string>) => ({ ...(env ?? {}) }),
    };
    return { body: loadWorkerFunction<(cfg: unknown) => Promise<void>>('spawnCliBody', scope), reachedManaged };
  }

  it.each([undefined, 'tmux', 'zellij', 'herdr', 'orca'])('rejects an adopt init without an observation target (%s)', async adoptSource => {
    const { body, reachedManaged } = spawnHarness();
    await expect(body({ adoptMode: true, adoptSource, cliId: 'traex', sessionId: 'adopt', backendType: 'tmux' }))
      .rejects.toThrow(/missing adopt terminal/i);
    expect(reachedManaged).not.toHaveBeenCalled();
  });

  it('keeps ordinary init on the managed launch path', async () => {
    const { body, reachedManaged } = spawnHarness();
    await expect(body({ cliId: 'traex', sessionId: 'managed', backendType: 'tmux' }))
      .rejects.toThrow('MANAGED_PREFLIGHT_REACHED');
    expect(reachedManaged).toHaveBeenCalledOnce();
  });
});

describe('resolved TraeX startup launch mode', () => {
  function launchMode(options: {
    requestedResume?: boolean;
    actualResume: boolean;
    id?: string;
    persistent?: boolean;
    adopt?: boolean;
    remote?: boolean;
    programStatus?: boolean;
  }) {
    const adapter = createTraexAdapter('/bin/true');
    const scope = {
      cliAdapter: adapter,
      programStatusStream: options.programStatus === false ? null : {},
      remoteWsUrl: options.remote ? 'ws://fixture-only' : undefined,
      shouldFenceTraexStartupInput,
      traexRestoredComposerReady,
      traexNativeStartupInputPending: false,
      traexFirstInputAdmissionPending: false,
    };
    const apply = loadWorkerFunction<(cfg: unknown, launch: unknown) => void>(
      'applyTraexStartupLaunchMode', scope,
    );
    apply({ cliId: 'traex', resume: options.requestedResume, adoptMode: options.adopt }, {
      resume: options.actualResume,
      nativeSessionId: options.id,
      persistentReattach: options.persistent ?? false,
    });
    return { scope, adapter };
  }

  it('fences a requested resume that actually falls back to fresh', () => {
    const { scope, adapter } = launchMode({ requestedResume: true, actualResume: false });
    expect(scope.traexNativeStartupInputPending).toBe(true);
    expect(scope.traexFirstInputAdmissionPending).toBe(true);
    expect(scope.cliAdapter).toBe(adapter);
  });

  it('declares the missing-ID fresh behavior used by the real adapter', () => {
    const { scope, adapter } = launchMode({ requestedResume: true, actualResume: false });
    expect(adapter.resumeRequiresCliSessionId).toBe(true);
    const args = adapter.buildArgs({
      sessionId: 'fixture-no-native-id', resume: true, resumeSessionId: '',
    });
    expect(args).not.toContain('resume');
    expect(scope.traexFirstInputAdmissionPending).toBe(true);
  });

  it('fences a genuine exact resume like a fresh launch and keeps its restored-screen recognizer', () => {
    const { scope, adapter } = launchMode({
      requestedResume: true, actualResume: true, id: '00000000-0000-4000-8000-000000000009',
    });
    expect(scope.traexNativeStartupInputPending).toBe(true);
    expect(scope.traexFirstInputAdmissionPending).toBe(true);
    expect(scope.cliAdapter.startupReadyFromHistory).not.toBe(adapter.startupReadyFromHistory);
  });

  it.each([
    { persistent: true },
    { adopt: true },
    { remote: true },
    { programStatus: false },
  ])('preserves existing non-fresh-fence contracts: %j', extra => {
    const { scope } = launchMode({ actualResume: false, ...extra });
    expect(scope.traexNativeStartupInputPending).toBe(false);
    expect(scope.traexFirstInputAdmissionPending).toBe(false);
  });

  // 源码结构护栏(K3)：合并曾删掉 spawn 前的首轮输入闸初始化，导致 TRAE 首条输入可能丢失；此处只守初始化顺序，不断言实现文本块全文。
  it('keeps the early startup input fence initialized before backend launch setup', () => {
    const source = readFileSync(join(process.cwd(), 'src/worker.ts'), 'utf8');
    const spawn = source.indexOf('async function spawnCliBody');
    const capability = source.indexOf('cliAdapter.supportsProgramStatus', spawn);
    const initialization = source.indexOf('traexNativeStartupInputPending = shouldFenceTraexStartupInput({', capability);
    const launchSetup = source.indexOf('const cardActionCapabilities', capability);
    expect(spawn).toBeGreaterThanOrEqual(0);
    expect(capability).toBeGreaterThan(spawn);
    expect(initialization).toBeGreaterThan(capability);
    expect(launchSetup).toBeGreaterThan(initialization);
  });
});
