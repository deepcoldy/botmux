import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCursorAdapter } from '../src/adapters/cli/cursor.js';
import { detectCliStartupBlocker } from '../src/core/cli-startup-blocker.js';
import { stripAnsiScreenText } from '../src/utils/idle-detector.js';
import {
  decideFirstWriteLiveness,
  isArgvFirstTurnTypeAheadBooted,
  matchesFirstWritePrompt,
  shouldArmArgvFirstTurnTypeAheadRecheck,
  shouldFlushTypeAheadOnBusyFirstPromptTimeout,
  shouldWriteNow,
} from '../src/utils/input-gate.js';
import { inputForcesSerialTurn, pendingInputAllowsTypeAhead } from '../src/utils/pending-input-queue.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const CURSOR_BUSY_COMPOSER_SCREEN = [
  '  ⠙ Running  10.26k tokens',
  '    Tip: Hit shift+tab to enable Plan Mode.',
  '',
  '  → Add a follow-up                                                         ctrl+c to stop',
  '',
  '  Gemini 4 Neon 1M High · MAX · 23.5%',
].join('\n');

const CURSOR_LOADING_SCREEN = [
  '  Cursor Agent',
  '',
  '  Loading…',
].join('\n');

const CURSOR_QUOTED_PROMPT_IN_SCROLLBACK = [
  '  Discussing "→ Add a follow-up" earlier in the thread',
  ...Array.from({ length: 30 }, (_, i) => `  boot line ${i + 1}`),
  '  Loading…',
].join('\n');

const CURSOR_LOGIN_BLOCKER_SCREEN = [
  '  Cursor Agent',
  '',
  '  Authentication required',
  '  Press any key to log in...',
].join('\n');

function makeHarness(opts: {
  screen: string;
  spawnArgvNeedsWorkingSeed?: boolean;
  awaitingFirstPrompt?: boolean;
  supportsTypeAhead?: boolean;
  readyGateHolding?: boolean;
  startupCommands?: string[];
} = { screen: CURSOR_BUSY_COMPOSER_SCREEN }) {
  const pendingMessages: any[] = [];
  const logs: string[] = [];
  const delivered: string[] = [];
  const scheduleBusyPatternIdleProbe = vi.fn();
  const releaseReadyGate = vi.fn(() => { scope.readyGateHolding = false; });
  const cancelFirstFlushSettle = vi.fn();
  const settleTimeoutRestartBeforeFlush = vi.fn();
  const cliAdapter = createCursorAdapter('/bin/cursor-agent');
  const now = Date.now();

  const scope: Record<string, any> = {
    pendingMessages,
    delivered,
    screen: opts.screen,
    initPromptMaterialized: true,
    cliRestartInProgress: false,
    backend: { captureViewport: () => scope.screen },
    renderer: { rawSnapshot: () => scope.screen },
    cliAdapter,
    cliSpawnGeneration: 1,
    freshnessInputQueue: { enqueueNormal: (next: any) => pendingMessages.push(next) },
    runtimePtyInputPolicy: () => ({ supportsTypeAhead: opts.supportsTypeAhead ?? (cliAdapter.supportsTypeAhead === true) }),
    pendingInputAllowsTypeAhead,
    inputForcesSerialTurn,
    rememberTurnLinkRefMode: () => {},
    activeTurnBlocks: () => false,
    activeTurnAuthority: { snapshot: () => undefined },
    directRpcTurnBlocksTypeAhead: () => false,
    programStatusBlockedHoldsTypeAhead: () => false,
    shouldWriteNow,
    shouldHoldCodexRunnerInput: () => false,
    piSubmitReadyGate: { shouldHold: () => false },
    sessionRenameInFlight: () => false,
    recoverSessionRenameAfterPersistentReattach: () => false,
    preemptActiveTurnForNewMessage: () => false,
    coalescePendingScheduledInputs: () => {},
    isHeldBotInput: () => false,
    heldBotInputAllowsTypeAhead: () => false,
    heldBotVisibleTurnClosed: () => false,
    traexAutoModelRuntimeEligible: () => false,
    traexPersistentReattachSteeringFence: () => undefined,
    traexQuestionDraftWaiting: false,
    hookReviewInputHold: false,
    notifyHookReviewInputHold: () => {},
    lastSpawnPersistentReattach: false,
    lastInitConfig: {
      cliId: 'cursor',
      ...(opts.startupCommands ? { startupCommands: opts.startupCommands } : {}),
    },
    effectiveBackendType: 'tmux',
    durableTurnInFlight: false,
    tuiPromptBlocking: false,
    isPromptReady: false,
    isFlushing: false,
    awaitingFirstPrompt: opts.awaitingFirstPrompt ?? true,
    spawnArgvNeedsWorkingSeed: opts.spawnArgvNeedsWorkingSeed ?? true,
    hasRunStartupCommands: false,
    firstWriteLivenessConfirmed: false,
    firstWriteLivenessHeld: false,
    firstWriteLivenessTimer: null,
    firstWriteSpawnedAtMs: now,
    firstWriteCaptureAtMs: 0,
    firstWriteCapturedViewport: undefined,
    FIRST_WRITE_CAPTURE_INTERVAL_MS: 500,
    FIRST_WRITE_LIVENESS_POLL_MS: 250,
    FIRST_WRITE_HELD_POLL_MS: 5_000,
    FIRST_PROMPT_HARD_TIMEOUT_MS: 90_000,
    READY_FLUSH_SETTLE_MS: 1_000,
    READY_FLUSH_SETTLE_CAP_MS: 6_000,
    lastPtyOutputAtMs: now,
    ptyOutputSeenThisSpawn: true,
    sessionStartSignalAtMs: undefined,
    commandLineWritesPending: 0,
    readyGateHolding: opts.readyGateHolding ?? false,
    readyGate: { shouldHold: () => scope.readyGateHolding },
    releaseReadyGate,
    cancelFirstFlushSettle,
    settleTimeoutRestartBeforeFlush,
    adapterInputBoxReady: () => undefined,
    backendScreenEvidenceIsAuthoritativeForMutation: () => true,
    hasPendingInputForFlush: () => pendingMessages.length > 0,
    detectCliStartupBlocker,
    matchesFirstWritePrompt,
    decideFirstWriteLiveness,
    isArgvFirstTurnTypeAheadBooted,
    shouldArmArgvFirstTurnTypeAheadRecheck,
    shouldFlushTypeAheadOnBusyFirstPromptTimeout,
    stripAnsiScreenText,
    idleDetector: {
      isStartupComplete: () => false,
      isStartupPending: () => false,
    },
    stopFirstWriteLivenessRecheck: () => {
      if (scope.firstWriteLivenessTimer) {
        clearTimeout(scope.firstWriteLivenessTimer);
        scope.firstWriteLivenessTimer = null;
      }
    },
    scheduleBusyPatternIdleProbe,
    // Models flushPending's real gate order: readyGate -> firstWriteMayProceed -> dequeue.
    flushPending: vi.fn(() => {
      if (scope.readyGate.shouldHold()) return;
      if (!scope.firstWriteMayProceed()) return;
      while (pendingMessages.length > 0) {
        const next = pendingMessages.shift()!;
        delivered.push(next.content);
      }
    }),
    log: (line: string) => logs.push(line),
    cliName: () => 'Cursor',
    send: vi.fn(),
  };

  for (const name of [
    'firstWriteScreen',
    'armFirstWriteLivenessRecheck',
    'firstWriteMayProceed',
    'argvFirstTurnTypeAheadBooted',
    'flushTypeAheadOnBusyFirstPromptTimeout',
    'sendToPty',
  ]) {
    scope[name] = loadWorkerFunction(name, scope);
  }

  return {
    scope,
    logs,
    pendingMessages,
    delivered,
    releaseReadyGate,
    cancelFirstFlushSettle,
    settleTimeoutRestartBeforeFlush,
  };
}

describe('Cursor argv-baked first turn type-ahead delivery', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('delivers a mid-turn follow-up immediately once the live Cursor composer is visible, without marking idle', () => {
    const { scope, logs, pendingMessages, delivered } = makeHarness({
      screen: CURSOR_BUSY_COMPOSER_SCREEN,
    });

    expect(scope.sendToPty('创建前先跟我确认下', 'om_followup_1', {})).toBe(true);
    expect(delivered).toEqual(['创建前先跟我确认下']);
    expect(pendingMessages).toHaveLength(0);
    expect(scope.isPromptReady).toBe(false);
    expect(scope.firstWriteLivenessTimer).toBeNull();
    expect(logs.some(l => l.includes('still booting'))).toBe(false);
  });

  it('holds an early follow-up while Loading… and delivers it via the real liveness poll once the composer mounts', async () => {
    const { scope, logs, pendingMessages, delivered } = makeHarness({
      screen: CURSOR_LOADING_SCREEN,
    });

    expect(scope.sendToPty('早到一秒的插话', 'om_followup_early', {})).toBe(true);
    expect(delivered).toEqual([]);
    expect(pendingMessages).toHaveLength(1);
    expect(scope.firstWriteLivenessTimer).not.toBeNull();
    expect(logs.some(l => l.includes('Cursor still booting'))).toBe(true);

    // Still loading: must NOT flush.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(delivered).toEqual([]);

    // Cursor finishes booting into Turn 1 and paints its live busy composer.
    scope.screen = CURSOR_BUSY_COMPOSER_SCREEN;
    scope.lastPtyOutputAtMs = Date.now();
    await vi.advanceTimersByTimeAsync(1_500);

    expect(delivered).toEqual(['早到一秒的插话']);
    expect(pendingMessages).toHaveLength(0);
    expect(scope.isPromptReady).toBe(false);
    expect(scope.firstWriteLivenessConfirmed).toBe(true);
    expect(scope.firstWriteLivenessTimer).toBeNull();
  });

  it('never flushes into Loading… when quoted prompt text sits above Cursor composer region, even past settle cap', async () => {
    const { scope, pendingMessages, delivered } = makeHarness({
      screen: CURSOR_QUOTED_PROMPT_IN_SCROLLBACK,
    });

    expect(scope.sendToPty('引用了旧文本的插话', 'om_followup_quoted', {})).toBe(true);
    expect(delivered).toEqual([]);

    // Advance well past READY_FLUSH_SETTLE_CAP_MS (6s): must STILL stay held.
    await vi.advanceTimersByTimeAsync(15_000);
    expect(delivered).toEqual([]);
    expect(pendingMessages).toHaveLength(1);
    expect(scope.firstWriteLivenessConfirmed).toBe(false);
  });

  it('keeps holding follow-ups on a real Cursor login blocker screen even past the 90s hard cap', async () => {
    expect(detectCliStartupBlocker(CURSOR_LOGIN_BLOCKER_SCREEN)).toMatchObject({
      kind: 'login',
      rule: 'cursor-press-any-key-login',
    });

    const { scope, pendingMessages, delivered } = makeHarness({
      screen: CURSOR_LOGIN_BLOCKER_SCREEN,
    });

    expect(scope.sendToPty('登录页期间的插话', 'om_followup_login', {})).toBe(true);
    expect(delivered).toEqual([]);

    // Advance past the 90s hard cap: blocker screen must never be typed into.
    await vi.advanceTimersByTimeAsync(100_000);
    expect(delivered).toEqual([]);
    expect(pendingMessages).toHaveLength(1);
    expect(scope.flushPending).not.toHaveBeenCalled();

    // Once the user finishes login and the live composer appears, delivery resumes.
    scope.screen = CURSOR_BUSY_COMPOSER_SCREEN;
    scope.lastPtyOutputAtMs = Date.now();
    await vi.advanceTimersByTimeAsync(7_000);
    expect(delivered).toEqual(['登录页期间的插话']);
  });

  it('stops the liveness poll cleanly when an early follow-up is cancelled before the composer mounts', async () => {
    for (const startupCommands of [undefined, ['/effort high']]) {
      const { scope, pendingMessages, delivered } = makeHarness({
        screen: CURSOR_LOADING_SCREEN,
        startupCommands,
      });

      expect(scope.sendToPty('将被取消的插话', 'om_cancel_me', {})).toBe(true);
      expect(scope.firstWriteLivenessTimer).not.toBeNull();

      // User cancels / drains the queued message before Cursor boots.
      pendingMessages.length = 0;
      await vi.advanceTimersByTimeAsync(500);

      expect(delivered).toEqual([]);
      expect(scope.firstWriteLivenessTimer).toBeNull();
    }
  });

  it('preserves boot-time queuing for non-argv Cursor spawns while awaitingFirstPrompt is true', () => {
    const { scope, delivered } = makeHarness({
      screen: CURSOR_BUSY_COMPOSER_SCREEN,
      spawnArgvNeedsWorkingSeed: false,
    });

    expect(scope.sendToPty('非 argv 首轮', 'om_non_argv', {})).toBe(true);
    expect(delivered).toEqual([]);
    expect(scope.firstWriteLivenessTimer).toBeNull();
  });

  describe('flushTypeAheadOnBusyFirstPromptTimeout', () => {
    it('drains queued follow-ups on busy hard timeout, releasing readyGate and cancelling settle without marking idle', () => {
      const { scope, pendingMessages, delivered, releaseReadyGate, cancelFirstFlushSettle, settleTimeoutRestartBeforeFlush } = makeHarness({
        screen: CURSOR_BUSY_COMPOSER_SCREEN,
        readyGateHolding: true,
      });
      pendingMessages.push({ content: '90s 后放行的追问', turnId: 'om_hard_timeout' });

      expect(scope.flushTypeAheadOnBusyFirstPromptTimeout(true)).toBe(true);
      expect(releaseReadyGate).toHaveBeenCalledWith('first-prompt hard timeout');
      expect(cancelFirstFlushSettle).toHaveBeenCalledOnce();
      expect(settleTimeoutRestartBeforeFlush).toHaveBeenCalledOnce();
      expect(delivered).toEqual(['90s 后放行的追问']);
      expect(scope.isPromptReady).toBe(false);
    });

    it('keeps readyGate holding on soft timeout (forced=false) instead of releasing it early', () => {
      const { scope, pendingMessages, delivered, releaseReadyGate, cancelFirstFlushSettle } = makeHarness({
        screen: CURSOR_BUSY_COMPOSER_SCREEN,
        readyGateHolding: true,
      });
      pendingMessages.push({ content: '15s 软超时追问', turnId: 'om_soft_timeout' });

      expect(scope.flushTypeAheadOnBusyFirstPromptTimeout(false)).toBe(true);
      expect(releaseReadyGate).not.toHaveBeenCalled();
      expect(cancelFirstFlushSettle).not.toHaveBeenCalled();
      expect(delivered).toEqual([]);
      expect(pendingMessages).toHaveLength(1);
    });

    it('does nothing for non-type-ahead adapters or when no pending input is queued', () => {
      const nonTa = makeHarness({
        screen: CURSOR_BUSY_COMPOSER_SCREEN,
        supportsTypeAhead: false,
      });
      nonTa.pendingMessages.push({ content: '非 type-ahead', turnId: 'om_nonta' });
      expect(nonTa.scope.flushTypeAheadOnBusyFirstPromptTimeout(true)).toBe(false);
      expect(nonTa.delivered).toEqual([]);

      const empty = makeHarness({ screen: CURSOR_BUSY_COMPOSER_SCREEN });
      expect(empty.scope.flushTypeAheadOnBusyFirstPromptTimeout(true)).toBe(false);
      expect(empty.scope.flushPending).not.toHaveBeenCalled();
    });
  });
});

// Edge-case regressions for the argv first-write composer gate.
describe('argv first-turn type-ahead adversarial regressions', () => {
  const MINIMAL_QUOTED_WITHIN_TAIL = [
    'Cursor Agent',
    'Discussing "→ Add a follow-up" earlier',
    'Loading…',
  ].join('\n');

  const TOOL_VIEW_WITHOUT_COMPOSER = [
    '  ⠙ Running  10.26k tokens',
    '  Output from a foreground tool',
    '',
  ].join('\n');

  it('P2-2: a quoted placeholder inside the retained tail is not a mounted composer', () => {
    const { scope, pendingMessages, delivered } = makeHarness({
      screen: MINIMAL_QUOTED_WITHIN_TAIL,
    });

    expect(scope.sendToPty('不应写进 Loading 的追问', 'om_quote_tail', {})).toBe(true);
    expect(delivered).toEqual([]);
    expect(pendingMessages).toHaveLength(1);
    expect(scope.firstWriteLivenessConfirmed).toBe(false);
  });

  it('does not treat an Agent Local placeholder-prefix draft as an empty composer', () => {
    const localDraft = [
      '  > Add a follow-up before noon',
      '  Loading…',
    ].join('\n');
    const { scope, pendingMessages, delivered } = makeHarness({ screen: localDraft });

    expect(scope.sendToPty('落在本地草稿旁的追问', 'om_local_draft', {})).toBe(true);
    expect(delivered).toEqual([]);
    expect(pendingMessages).toHaveLength(1);
  });

  it('still admits the exact Agent Local composer row and its busy stop-hint row', () => {
    const exact = makeHarness({ screen: '  > Add a follow-up' });
    expect(exact.scope.sendToPty('精确 Local 占位', 'om_local_exact', {})).toBe(true);
    expect(exact.delivered).toEqual(['精确 Local 占位']);

    const busy = makeHarness({ screen: '  > Add a follow-up                ctrl+c to stop' });
    expect(busy.scope.sendToPty('Local busy 行', 'om_local_busy', {})).toBe(true);
    expect(busy.delivered).toEqual(['Local busy 行']);
  });

  it('P2-1: a later follow-up still delivers after the composer hides once the spawn proved it', () => {
    const { scope, delivered } = makeHarness({
      screen: CURSOR_BUSY_COMPOSER_SCREEN,
    });

    expect(scope.sendToPty('第一条追问', 'om_first', {})).toBe(true);
    expect(delivered).toEqual(['第一条追问']);
    expect(scope.firstWriteLivenessConfirmed).toBe(true);

    // Cursor switches to a tool view whose tail has no composer row.
    scope.screen = TOOL_VIEW_WITHOUT_COMPOSER;
    expect(scope.sendToPty('第二条追问', 'om_second', {})).toBe(true);
    expect(delivered).toEqual(['第一条追问', '第二条追问']);
  });

  it('P2-3: busy-timeout flush refuses hard-cap admission without composer evidence or a prior confirmed write', () => {
    const { scope, pendingMessages, delivered } = makeHarness({
      screen: CURSOR_LOADING_SCREEN,
    });
    pendingMessages.push({ content: 'cold-resume follow-up', turnId: 'om_cold' });
    // Simulate the 90s hard cap having elapsed since this spawn.
    scope.firstWriteSpawnedAtMs = Date.now() - 90_001;
    scope.firstWriteLivenessConfirmed = false;

    expect(scope.flushTypeAheadOnBusyFirstPromptTimeout(true)).toBe(false);
    expect(scope.flushPending).not.toHaveBeenCalled();
    expect(delivered).toEqual([]);
    expect(pendingMessages).toHaveLength(1);
  });
});
