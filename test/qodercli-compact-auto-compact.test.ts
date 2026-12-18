import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __testOnly_resetBotRegistry, getBot, registerBot } from '../src/bot-registry.js';
import { createQodercliAdapter } from '../src/adapters/cli/qodercli.js';
import {
  autoCompactBlockers,
  isAutoCompactEligible,
  shouldDeferAutoCompactForAwaySummary,
  supportsNativeAutoCompact,
  supportsNativeAutoCompactRuntime,
} from '../src/core/auto-compact.js';
import { resolvePassthroughCommands } from '../src/core/command-handler.js';
import { classifySlash } from '../src/core/command-router.js';
import {
  IDLE_AUTO_COMPACT_DEFAULT_MINUTES,
  IDLE_AUTO_COMPACT_TURN_PREFIX,
  applyIdleAutoCompactSetting,
  noteIdleAutoCompactTurnEnded,
  noteIdleAutoCompactTurnStarted,
  runIdleAutoCompactSweep,
  supportsIdleAutoCompact,
} from '../src/core/idle-auto-compact.js';
import {
  cliHasNoRawPassthroughSurface,
  cliSupportsCompactAction,
  isCompactCommandContent,
  narrowFramedPassthroughCommands,
} from '../src/core/passthrough-commands.js';
import { minimaxCompactQueueSuppressesPromptReady } from '../src/core/inject-queue-policy.js';
import { t as translate, localeForBot } from '../src/i18n/index.js';
import { promptCacheKeepaliveRefusal } from '../src/core/prompt-cache-keepalive-gate.js';
import { finalizeRawCommandDelivery } from '../src/core/raw-command-writer.js';
import { classifyRawDispatchFailure } from '../src/core/raw-dispatch-failure.js';
import { readUnattendedComposerScreen } from '../src/core/unattended-composer-screen.js';
import { sessionKey, type DaemonSession } from '../src/core/types.js';
import { cascadeTiming } from '../src/core/cli-idle-wait.js';
import { setActiveSessionsRegistry, stampIdleSinceAt } from '../src/core/worker-pool.js';
import {
  __testOnly_autoCompactSnapshot as autoCompactSnapshot,
  __testOnly_deliverPassthroughToExistingSession as deliverPassthrough,
  __testOnly_activeSessions,
  __testOnly_executeThreadSlash,
  type ThreadSlashContext,
} from '../src/daemon.js';
import * as sessionStore from '../src/services/session-store.js';
import { contextPercentUsed } from '../src/im/lark/md-card.js';
import { claudeSwitchKindForCommand } from '../src/utils/claude-switch-confirm.js';
import type { ScreenRow } from '../src/utils/terminal-cells.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const APP_ID = 'app-qoder-compact';

function setupBot(overrides: {
  cliId?: string;
  customPassthroughCommands?: string[];
  disabledPassthroughCommands?: string[];
} = {}) {
  __testOnly_resetBotRegistry();
  registerBot({
    larkAppId: APP_ID,
    larkAppSecret: 'secret-fixture',
    cliId: (overrides.cliId ?? 'qodercli') as any,
    lang: 'en',
    customPassthroughCommands: overrides.customPassthroughCommands,
    disabledPassthroughCommands: overrides.disabledPassthroughCommands,
  });
  const bot = getBot(APP_ID);
  const replySpy = vi.fn(async () => ({ code: 0, data: { message_id: 'om_reply' } }));
  (bot.client as any).im = {
    v1: { message: { reply: replySpy, create: replySpy } },
    message: { reply: replySpy, create: replySpy },
  };
  return { bot, replySpy };
}

function makeLiveSession(
  cliId = 'qodercli',
  overrides: {
    backendType?: string;
    cliReady?: boolean;
    lastScreenStatus?: DaemonSession['lastScreenStatus'];
  } = {},
): DaemonSession {
  const worker = Object.assign(new EventEmitter(), {
    killed: false,
    connected: true,
    exitCode: null,
    signalCode: null,
    send: vi.fn(() => true),
    kill: vi.fn(),
  }) as any;
  const ds = {
    session: {
      sessionId: `sess-${cliId}-compact`,
      chatId: 'oc_qoder_compact',
      rootMessageId: 'om_root_qoder',
      title: 'qoder-compact-test',
      status: 'active',
      createdAt: new Date().toISOString(),
      scope: 'thread',
      chatType: 'group',
      larkAppId: APP_ID,
      ownerOpenId: 'ou_owner',
      workingDir: '/tmp',
      cliId,
      backendType: overrides.backendType ?? 'pty',
    },
    initConfig: {
      cliId,
      backendType: overrides.backendType ?? 'pty',
    },
    worker,
    workerReady: true,
    cliReady: overrides.cliReady ?? true,
    workerGeneration: 1,
    workerPort: null,
    workerToken: null,
    larkAppId: APP_ID,
    chatId: 'oc_qoder_compact',
    chatType: 'group',
    scope: 'thread',
    spawnedAt: Date.now(),
    lastMessageAt: Date.now(),
    hasHistory: true,
    workingDir: '/tmp',
    lastScreenStatus: overrides.lastScreenStatus ?? 'idle',
  } as unknown as DaemonSession;
  setActiveSessionsRegistry(new Map([[sessionKey('om_root_qoder', ds.larkAppId), ds]]));
  return ds;
}

function cellsOf(text: string): ScreenRow[] {
  return text.split('\n').map(line => Array.from(line).map(ch => ({ ch, dim: false, inverse: false })));
}

function rendererShowing(text: string) {
  return { viewportCells: vi.fn(() => cellsOf(text)), xterm: { cols: 160, rows: 50 } };
}

describe('Qoder CLI chat /compact routing & framed bare delivery', () => {
  beforeEach(() => {
    vi.spyOn(sessionStore, 'updateSession').mockImplementation(() => undefined as any);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setActiveSessionsRegistry(new Map());
    __testOnly_resetBotRegistry();
  });

  it('keeps qodercli in NO_RAW_PASSTHROUGH_CLI_IDS while exposing ONLY /compact via narrow framed passthrough', () => {
    setupBot({
      cliId: 'qodercli',
      customPassthroughCommands: ['/custom-cmd', '/usage'],
    });
    expect(cliHasNoRawPassthroughSurface('qodercli')).toBe(true);
    expect(cliSupportsCompactAction('qodercli')).toBe(true);
    expect(narrowFramedPassthroughCommands('qodercli')).toEqual(['/compact']);
    expect(narrowFramedPassthroughCommands('atomcode')).toEqual(['/compact']);
    expect(narrowFramedPassthroughCommands('minimax')).toEqual([]);
    expect(narrowFramedPassthroughCommands('codex-app')).toEqual(['/compact']);
    expect(narrowFramedPassthroughCommands('dsh')).toEqual([]);
    expect(narrowFramedPassthroughCommands('riff')).toEqual([]);

    const passthrough = resolvePassthroughCommands(APP_ID, 'qodercli');
    expect([...passthrough]).toEqual(['/compact']);
    expect(passthrough.has('/compact')).toBe(true);
    expect(passthrough.has('/unknown')).toBe(false);
    expect(passthrough.has('/usage')).toBe(false);
    expect(passthrough.has('/diff')).toBe(false);
    expect(passthrough.has('/clear')).toBe(false);
    expect(passthrough.has('/btw')).toBe(false);
    expect(passthrough.has('/custom-cmd')).toBe(false);

    // Other no-raw CLIs without narrow framed passthrough remain empty.
    expect(resolvePassthroughCommands(APP_ID, 'minimax').size).toBe(0);
    expect([...resolvePassthroughCommands(APP_ID, 'codex-app')]).toEqual(['/compact']);
    expect(resolvePassthroughCommands(APP_ID, 'dsh').size).toBe(0);
  });

  it('routes chat /compact (with or without instructions) as passthrough while keeping non-compact slash commands off passthrough', () => {
    setupBot({ cliId: 'qodercli' });
    const passthrough = resolvePassthroughCommands(APP_ID, 'qodercli');

    expect(classifySlash({
      cliId: 'qodercli',
      text: '/compact',
      context: 'thread',
      phase: 'ready',
      passthrough,
      coldStartPassthrough: new Set(),
      senderIsBot: false,
      acceptSlashFromBots: true,
    })).toEqual({
      kind: 'passthrough',
      cmd: '/compact',
      content: '/compact',
      delivery: 'to_session',
    });

    expect(classifySlash({
      cliId: 'qodercli',
      text: '/compact focus on auth changes',
      context: 'thread',
      phase: 'ready',
      passthrough,
      coldStartPassthrough: new Set(),
      senderIsBot: false,
      acceptSlashFromBots: true,
    })).toEqual({
      kind: 'passthrough',
      cmd: '/compact',
      content: '/compact focus on auth changes',
      delivery: 'to_session',
    });

    // New topic without session never cold-starts a session on /compact.
    expect(classifySlash({
      cliId: 'qodercli',
      text: '/compact',
      context: 'new-topic',
      phase: 'none',
      passthrough,
      coldStartPassthrough: new Set(),
      senderIsBot: false,
      acceptSlashFromBots: true,
    })).toEqual({
      kind: 'passthrough',
      cmd: '/compact',
      content: '/compact',
      delivery: 'to_session',
    });

    // Non-compact unknown or TUI-only commands do NOT raw-passthrough.
    for (const cmd of ['/unknown', '/usage', '/diff', '/clear', '/mcp', '/review', '/btw']) {
      expect(classifySlash({
        cliId: 'qodercli',
        text: cmd,
        context: 'thread',
        phase: 'ready',
        passthrough,
        coldStartPassthrough: new Set(),
        senderIsBot: false,
        acceptSlashFromBots: true,
      })).toEqual({
        kind: 'forward',
        reason: 'unknown_slash',
        cmd,
      });
    }
  });

  it('delivers bare /compact to the Qoder worker without BotMux XML envelope and fences cliReady', () => {
    setupBot({ cliId: 'qodercli' });
    const ds = makeLiveSession('qodercli');

    const accepted = deliverPassthrough(ds, '/compact', '/compact', 'om_root_qoder', APP_ID, {
      messageId: 'om_chat_compact_1',
      replyRootId: 'om_root_qoder',
      senderOpenId: 'ou_owner',
      senderIsBot: false,
      substitute: false,
    });
    expect(accepted).toBe(true);
    expect(ds.cliReady).toBe(false);
    expect(ds.worker!.send).toHaveBeenCalledTimes(1);
    const payload = (ds.worker!.send as any).mock.calls[0][0];
    expect(payload).toMatchObject({
      type: 'raw_input',
      content: '/compact',
      turnId: 'om_chat_compact_1',
    });
    expect(payload.content).not.toContain('<sender>');
    expect(payload.content).not.toContain('<user_message>');
  });

  it('honors bot disabledPassthroughCommands deny-wins for qodercli /compact', () => {
    setupBot({ cliId: 'qodercli', disabledPassthroughCommands: ['/compact'] });
    expect(resolvePassthroughCommands(APP_ID, 'qodercli').has('/compact')).toBe(false);

    const ds = makeLiveSession('qodercli');
    const accepted = deliverPassthrough(ds, '/compact', '/compact', 'om_root_qoder', APP_ID, {
      messageId: 'om_chat_compact_disabled',
      replyRootId: 'om_root_qoder',
      senderOpenId: 'ou_owner',
      senderIsBot: false,
      substitute: false,
    });
    expect(accepted).toBe(false);
    expect(ds.worker!.send).not.toHaveBeenCalled();
  });

  it('frames bare /compact through Qoder adapter deliverRawInput without XML wrapping', async () => {
    const written: string[] = [];
    const backend = { write: vi.fn((bytes: string) => { written.push(bytes); return true; }) };
    const adapter = createQodercliAdapter('/not-executed');
    expect(adapter.runnerFramedInput).toBe(true);

    class SubmissionWriteError extends Error {
      constructor(message: string, readonly recoveryFailureReason?: string,
        readonly submissionStarted = true, readonly runnerGenerationUnsafe = false) { super(message); }
    }
    const scope: Record<string, any> = {
      cliAdapter: adapter,
      SubmissionWriteError,
      commandLineWriteTail: Promise.resolve(),
      commandLineWritesPending: 0,
      backend,
      lastInitConfig: { cliId: 'qodercli', adoptMode: false },
      isPromptReady: true,
      isFlushing: false,
      cliRestartInProgress: false,
      currentBotmuxTurnId: undefined,
      pendingRawInputs: [],
      captureRevision: 0,
      captureIdentityAnnounced: false,
      renderer: undefined,
      usageLimitTracker: { beginTurn() {} },
      currentUsageLimitSnapshot: () => undefined,
      applyMojoLivePatch() {},
      tmuxScrolledHalfPages: 0,
      traexAutoModelController: undefined,
      activeTurnAuthority: { inheritOrStartControl: () => true },
      setCaptureIdentity: (id: string) => { scope.currentBotmuxTurnId = id; },
      markTurnRetired() {},
      markTurnExecutionStart() {},
      stampMojoTurnMark() {},
      writeCliPidMarker() {},
      publishSandboxRelayCapability() {},
      claudeBtwQuestion: () => undefined,
      classifyRawDispatchFailure,
      isWorkflowWorker: () => false,
      claudeSwitchKindForCommand,
      disarmSwitchConfirm() {},
      disarmBtwCapture() {},
      emitTurnTerminal() {},
      send() {},
      sendFatalWorkerErrorAndExit: async () => {},
      finalizeRawCommandDelivery,
      flushPending: async () => {},
      idleDetector: { reset() {} },
      log() {},
      t: (s: string) => s,
      cliName: () => 'Qoder CLI',
    };
    for (const name of ['sendRawCommandLine', 'runAmbiguousSubmissionTransaction', 'sendRawCommandLineWithRecoveryFence', 'deliverRawInput']) {
      scope[name] = loadWorkerFunction(name, scope);
    }

    await scope.deliverRawInput({ type: 'raw_input', content: '/compact', turnId: 'qoder-compact-turn' });
    expect(written).toHaveLength(1);
    const prefix = '::botmux-qodercli:';
    expect(written[0].startsWith(prefix)).toBe(true);
    const frame = JSON.parse(Buffer.from(written[0].slice(prefix.length).replace(/\r?\n?$/, ''), 'base64').toString('utf8'));
    expect(frame).toEqual({
      type: 'message',
      content: '/compact',
      replyTurnId: 'qoder-compact-turn',
    });
  });
});

describe('Qoder CLI threshold & idle auto-compact support', () => {
  beforeEach(() => {
    vi.spyOn(sessionStore, 'updateSession').mockImplementation(() => undefined as any);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setActiveSessionsRegistry(new Map());
    __testOnly_resetBotRegistry();
  });

  it('enables supportsNativeAutoCompact and supportsNativeAutoCompactRuntime for qodercli alongside codex-app', () => {
    expect(supportsNativeAutoCompact('qodercli')).toBe(true);
    expect(supportsNativeAutoCompact('claude-code')).toBe(true);
    expect(supportsNativeAutoCompact('codex')).toBe(true);
    expect(supportsNativeAutoCompact('atomcode')).toBe(true);
    expect(supportsNativeAutoCompact('minimax')).toBe(false);
    expect(supportsNativeAutoCompact('codex-app')).toBe(true);

    for (const backendType of ['pty', 'tmux', 'hc', 'zmx', undefined]) {
      expect(supportsNativeAutoCompactRuntime('qodercli', backendType, false)).toBe(true);
    }
    expect(supportsNativeAutoCompactRuntime('minimax', 'tmux', false)).toBe(false);
    expect(supportsNativeAutoCompactRuntime('codex-app', 'pty', false)).toBe(true);
  });

  it('evaluates autoCompactSnapshot.supportsCompact to true for qodercli (and false when bot-disabled or unsupported)', () => {
    setupBot({ cliId: 'qodercli' });
    const qoderDs = makeLiveSession('qodercli', { backendType: 'pty' });
    const snap = autoCompactSnapshot(qoderDs);
    expect(snap.supportsCompact).toBe(true);
    expect(autoCompactBlockers(snap)).toEqual([]);
    expect(isAutoCompactEligible(snap)).toBe(true);

    // Remote-runner backend is still blocked even for qodercli.
    const remoteQoder = makeLiveSession('qodercli', { backendType: 'remote-runner' });
    const remoteSnap = autoCompactSnapshot(remoteQoder);
    expect(remoteSnap.remoteRunner).toBe(true);
    expect(autoCompactBlockers(remoteSnap)).toContain('remote_runner');
    expect(isAutoCompactEligible(remoteSnap)).toBe(false);

    // MiniMax remains unsupported.
    const minimaxDs = makeLiveSession('minimax', { backendType: 'pty' });
    const minimaxSnap = autoCompactSnapshot(minimaxDs);
    expect(minimaxSnap.supportsCompact).toBe(false);
    expect(autoCompactBlockers(minimaxSnap)).toContain('compact_unsupported');
    expect(isAutoCompactEligible(minimaxSnap)).toBe(false);

    // Explicit bot blacklist disables qodercli auto-compact too.
    setupBot({ cliId: 'qodercli', disabledPassthroughCommands: ['/compact'] });
    const disabledSnap = autoCompactSnapshot(qoderDs);
    expect(disabledSnap.supportsCompact).toBe(false);
    expect(autoCompactBlockers(disabledSnap)).toContain('compact_unsupported');
  });

  it('enables idle auto-compact for qodercli and fires sweep when Qoder usage contextPercentUsed / tokens qualify', () => {
    expect(supportsIdleAutoCompact({
      cliId: 'qodercli',
      backendType: 'pty',
      codexRpcInput: false,
      adopted: false,
      headless: false,
      vcMeetingReceiver: false,
    })).toBe(true);
    expect(supportsIdleAutoCompact({
      cliId: 'qodercli',
      backendType: 'tmux',
      codexRpcInput: false,
      adopted: false,
      headless: false,
      vcMeetingReceiver: false,
    })).toBe(true);
    expect(supportsIdleAutoCompact({
      cliId: 'qodercli',
      backendType: 'remote-runner',
      codexRpcInput: false,
      adopted: false,
      headless: false,
      vcMeetingReceiver: false,
    })).toBe(false);
    expect(supportsIdleAutoCompact({
      cliId: 'qodercli',
      backendType: 'pty',
      codexRpcInput: false,
      adopted: true,
      headless: false,
      vcMeetingReceiver: false,
    })).toBe(false);
    expect(supportsIdleAutoCompact({
      cliId: 'minimax',
      backendType: 'pty',
      codexRpcInput: false,
      adopted: false,
      headless: false,
      vcMeetingReceiver: false,
    })).toBe(false);

    setupBot({ cliId: 'qodercli' });
    const MIN = 60_000;
    const T0 = Date.UTC(2026, 10, 2, 1, 0, 0);
    const ds = makeLiveSession('qodercli', { backendType: 'pty', lastScreenStatus: 'working' });
    applyIdleAutoCompactSetting(ds.session, { enabled: true });
    noteIdleAutoCompactTurnStarted(ds, 'om_qoder_turn_1', T0 - 2 * MIN);
    ds.idleAutoCompactArm!.busy = true;
    const prev = ds.lastScreenStatus;
    ds.lastScreenStatus = 'idle';
    stampIdleSinceAt(ds, prev, T0);

    // Qoder usage snapshot exposes context.usedTokens and context.percentUsed.
    const qoderUsage = {
      context: { usedTokens: 160_000, windowTokens: 200_000, percentUsed: 80 },
    };
    expect(contextPercentUsed(qoderUsage)).toBe(80);

    const compact = vi.fn((session: DaemonSession, turnId: string) => {
      noteIdleAutoCompactTurnStarted(session, turnId);
      return true;
    });
    const notify = vi.fn();
    const sent = runIdleAutoCompactSweep([ds], {
      now: () => T0 + IDLE_AUTO_COMPACT_DEFAULT_MINUTES * MIN,
      supported: session => supportsIdleAutoCompact({
        cliId: session.session.cliId ?? 'qodercli',
        backendType: session.initConfig?.backendType ?? session.session.backendType,
        codexRpcInput: false,
        adopted: false,
        headless: false,
        vcMeetingReceiver: false,
      }),
      blockers: session => autoCompactBlockers(autoCompactSnapshot(session)),
      contextTokens: () => qoderUsage.context.usedTokens,
      persist: () => {},
      compact,
      notify,
      log: () => {},
    });
    expect(sent).toBe(1);
    expect(compact).toHaveBeenCalledTimes(1);
    const turnId = compact.mock.calls[0][1];
    expect(turnId.startsWith(IDLE_AUTO_COMPACT_TURN_PREFIX)).toBe(true);

    // Complete the compact turn and verify settlement.
    ds.lastScreenStatus = 'working';
    stampIdleSinceAt(ds, 'idle', T0 + IDLE_AUTO_COMPACT_DEFAULT_MINUTES * MIN + 1_000);
    expect(noteIdleAutoCompactTurnEnded(ds, turnId, 'completed')).toBe(true);
    ds.lastScreenStatus = 'idle';
    stampIdleSinceAt(ds, 'working', T0 + IDLE_AUTO_COMPACT_DEFAULT_MINUTES * MIN + 5_000);
    runIdleAutoCompactSweep([ds], {
      now: () => T0 + (IDLE_AUTO_COMPACT_DEFAULT_MINUTES + 1) * MIN,
      supported: () => true,
      blockers: () => [],
      contextTokens: () => qoderUsage.context.usedTokens,
      persist: () => {},
      compact,
      notify,
      log: () => {},
    });
    expect(notify).toHaveBeenCalledWith(ds, {
      kind: 'compacted',
      idleMinutes: IDLE_AUTO_COMPACT_DEFAULT_MINUTES,
      tokens: 160_000,
    });
  });
});

describe('unattendedRawInputRefusal for framed runners vs TUI CLIs', () => {
  const RULE = '─'.repeat(80);
  const COMPOSER = [RULE, '❯ ', RULE].join('\n');
  const CODEX_COMPOSER = readFileSync(
    new URL('./fixtures/codex-startup/zmx-history-initialized.txt', import.meta.url),
    'utf8',
  );

  function codexInputState(viewport: string, cursorX = 2) {
    const lines = viewport.split(/\r?\n/);
    const cursorY = lines.findIndex(line => /^\s*[›»]/.test(line));
    if (cursorY < 0) throw new Error('fixture has no Codex composer');
    return { viewport, cursor: { x: cursorX, y: cursorY } };
  }

  function workerGateHarness(overrides: Record<string, unknown> = {}) {
    const scope: Record<string, any> = {
      renderer: rendererShowing(COMPOSER),
      backendScreenEvidenceIsAuthoritativeForMutation: () => true,
      readUnattendedComposerScreen,
      webResizedBackendGrid: undefined,
      promptCacheKeepaliveRefusal,
      backend: {},
      cliAdapter: { readyPattern: /❯/ },
      cliRestartInProgress: false,
      isPromptReady: true,
      tuiPromptBlocking: false,
      bareShellLaunchBlocked: false,
      isFlushing: false,
      injectionFlushing: false,
      pendingMessages: [],
      pendingRawInputs: [],
      pendingInjections: [],
      pendingSessionRename: null,
      closeRequested: false,
      commandLineWritesPending: 0,
      cliSubmissionInFlight: null,
      lastInitConfig: { cliId: 'claude-code' },
      awaySummaryFocus: { isActive: false },
      ...overrides,
    };
    scope.unattendedComposerScreen ??= loadWorkerFunction<() => unknown>('unattendedComposerScreen', scope);
    scope.shouldDeferAutoCompactForAwaySummary = shouldDeferAutoCompactForAwaySummary;
    scope.deferAutoCompactForAwaySummary = loadWorkerFunction('deferAutoCompactForAwaySummary', scope);
    const refuseWithScreen = loadWorkerFunction<
      (msg: { type?: string; turnId?: string; requireSafeComposer?: true }) => { refusal: string } | undefined
    >('unattendedRawInputRefusal', scope);
    return {
      refuse: (msg: { type?: string; turnId?: string; requireSafeComposer?: true }) => refuseWithScreen(msg)?.refusal,
      scope,
    };
  }

  it('allows framed runner (qodercli) when idle with requireSafeComposer even without TUI screen evidence', () => {
    const renderer = rendererShowing('arbitrary non-composer output');
    const { refuse } = workerGateHarness({
      lastInitConfig: { cliId: 'qodercli' },
      cliAdapter: { runnerFramedInput: true, readyPattern: /^›\r?$/m },
      renderer,
      backendScreenEvidenceIsAuthoritativeForMutation: () => false,
    });
    expect(refuse({ type: 'raw_input', turnId: 'auto-compact:q1', requireSafeComposer: true })).toBeUndefined();
    expect(renderer.viewportCells).not.toHaveBeenCalled();

    // Also works when renderer is completely absent.
    expect(workerGateHarness({
      lastInitConfig: { cliId: 'qodercli' },
      cliAdapter: { runnerFramedInput: true, readyPattern: /^›\r?$/m },
      renderer: undefined,
      backendScreenEvidenceIsAuthoritativeForMutation: () => false,
    }).refuse({ type: 'raw_input', turnId: 'auto-compact:idle:q2', requireSafeComposer: true })).toBeUndefined();
  });

  it.each([
    ['missing backend', { backend: undefined }, 'no_backend'],
    ['missing adapter', { cliAdapter: undefined }, 'no_backend'],
    ['shutdown requested', { closeRequested: true }, 'no_backend'],
    ['restarting', { cliRestartInProgress: true }, 'restarting'],
    ['busy / active turn (prompt not ready)', { isPromptReady: false }, 'prompt_not_ready'],
    ['pending ask / TUI prompt', { tuiPromptBlocking: true }, 'tui_prompt_open'],
    ['bare shell blocked', { bareShellLaunchBlocked: true }, 'bare_shell'],
    ['flushing ordinary message', { isFlushing: true }, 'input_pending'],
    ['flushing injection', { injectionFlushing: true }, 'input_pending'],
    ['queued message', { pendingMessages: [{}] }, 'input_pending'],
    ['queued raw input', { pendingRawInputs: [{}] }, 'input_pending'],
    ['queued injection', { pendingInjections: [{}] }, 'input_pending'],
    ['pending session rename', { pendingSessionRename: {} }, 'input_pending'],
    ['active command line write', { commandLineWritesPending: 1 }, 'input_pending'],
    ['active CLI submission in flight', { cliSubmissionInFlight: { turnId: 't1' } }, 'input_pending'],
  ] as const)('still refuses framed runner (qodercli) on %s', (_label, override, expected) => {
    const { refuse } = workerGateHarness({
      lastInitConfig: { cliId: 'qodercli' },
      cliAdapter: { runnerFramedInput: true, readyPattern: /^›\r?$/m },
      renderer: undefined,
      backendScreenEvidenceIsAuthoritativeForMutation: () => false,
      ...override,
    });
    expect(refuse({ type: 'raw_input', turnId: 'auto-compact:q3', requireSafeComposer: true })).toBe(expected);
  });

  it('keeps full TUI composer checks intact for claude-code and codex', () => {
    // Claude Code: missing screen evidence refuses; draft refuses; clean framed composer passes.
    expect(workerGateHarness({
      lastInitConfig: { cliId: 'claude-code' },
      cliAdapter: { readyPattern: /❯/ },
      renderer: undefined,
    }).refuse({ requireSafeComposer: true })).toBe('no_screen_evidence');

    expect(workerGateHarness({
      lastInitConfig: { cliId: 'claude-code' },
      cliAdapter: { readyPattern: /❯/ },
      renderer: rendererShowing(COMPOSER.replace('❯ ', '❯ unsent draft')),
    }).refuse({ requireSafeComposer: true })).toBe('composer_not_empty');

    expect(workerGateHarness({
      lastInitConfig: { cliId: 'claude-code' },
      cliAdapter: { readyPattern: /❯/ },
      renderer: rendererShowing(COMPOSER),
    }).refuse({ requireSafeComposer: true })).toBeUndefined();

    // Codex: missing captureInputState refuses; draft refuses; empty composer passes.
    expect(workerGateHarness({
      lastInitConfig: { cliId: 'codex' },
      cliAdapter: { readyPattern: /[›»](?!\s*\d+\.)|\d+% left/ },
      backend: {},
    }).refuse({ requireSafeComposer: true })).toBe('no_screen_evidence');

    const draft = CODEX_COMPOSER.replace('› Ask Codex to do anything', '› unsent codex draft');
    expect(workerGateHarness({
      lastInitConfig: { cliId: 'codex' },
      cliAdapter: { readyPattern: /[›»](?!\s*\d+\.)|\d+% left/ },
      backend: { captureInputState: () => codexInputState(draft, 20) },
    }).refuse({ requireSafeComposer: true })).toBe('composer_not_empty');

    expect(workerGateHarness({
      lastInitConfig: { cliId: 'codex' },
      cliAdapter: { readyPattern: /[›»](?!\s*\d+\.)|\d+% left/ },
      backend: { captureInputState: () => codexInputState(CODEX_COMPOSER) },
    }).refuse({ requireSafeComposer: true })).toBeUndefined();
  });

  it('enforces runnerFramedInput directly in promptCacheKeepaliveRefusal', () => {
    expect(promptCacheKeepaliveRefusal({
      hasBackend: true,
      restarting: false,
      promptReady: true,
      tuiPromptOpen: false,
      bareShell: false,
      inputPending: false,
      runnerFramedInput: true,
    })).toBeUndefined();

    expect(promptCacheKeepaliveRefusal({
      hasBackend: true,
      restarting: false,
      promptReady: false,
      tuiPromptOpen: false,
      bareShell: false,
      inputPending: false,
      runnerFramedInput: true,
    })).toBe('prompt_not_ready');

    expect(promptCacheKeepaliveRefusal({
      hasBackend: true,
      restarting: false,
      promptReady: true,
      tuiPromptOpen: false,
      bareShell: false,
      inputPending: false,
      runnerFramedInput: false,
    })).toBe('no_screen_evidence');
  });
});

describe('executeThreadSlash chat /compact guard wiring', () => {
  beforeEach(() => {
    vi.spyOn(sessionStore, 'updateSession').mockImplementation(() => undefined as any);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    __testOnly_activeSessions.clear();
    setActiveSessionsRegistry(new Map());
    __testOnly_resetBotRegistry();
  });

  function threadSlashContext(messageId: string, text = '/compact'): ThreadSlashContext {
    return {
      ctx: {
        chatId: 'oc_qoder_compact',
        messageId,
        chatType: 'group',
        scope: 'thread',
        anchor: 'om_root_qoder',
        larkAppId: APP_ID,
      } as ThreadSlashContext['ctx'],
      data: {
        sender: { sender_id: { open_id: 'ou_owner' }, sender_type: 'user' },
        message: {
          message_id: messageId,
          chat_id: 'oc_qoder_compact',
          chat_type: 'group',
          message_type: 'text',
          content: JSON.stringify({ text }),
        },
      },
      larkAppId: APP_ID,
      scope: 'thread',
      anchor: 'om_root_qoder',
      replyRootId: 'om_root_qoder',
      parsed: { messageId, content: text, senderId: 'ou_owner', mentions: [] } as ThreadSlashContext['parsed'],
      resources: [],
      cmdContent: text,
      routingChatId: 'oc_qoder_compact',
      chatType: 'group',
      chatId: 'oc_qoder_compact',
      senderOpenId: 'ou_owner',
      senderUnionId: undefined,
      teamTrustUnionId: undefined,
      teamTrustAppId: undefined,
      isBotSenderType: false,
      isForeignBotSender: false,
      substituteTrigger: undefined,
      getThreadSender: async () => ({ openId: 'ou_owner', type: 'user' as const }),
    };
  }

  function registerDaemonSession(ds: DaemonSession): void {
    __testOnly_activeSessions.set(sessionKey('om_root_qoder', APP_ID), ds);
  }

  it('replies compact_busy and delivers nothing when cliReady is false', async () => {
    const { replySpy } = setupBot({ cliId: 'qodercli' });
    const ds = makeLiveSession('qodercli', { cliReady: false });
    registerDaemonSession(ds);

    const handled = await __testOnly_executeThreadSlash(threadSlashContext('om_chat_compact_busy1'));

    expect(handled).toBe(true);
    expect(ds.worker!.send).not.toHaveBeenCalled();
    // Assert the compact_busy i18n key is wired; derive the expected wording
    // from the catalog instead of pinning the translated copy.
    const expectedBusy = translate('card.action.compact_busy', undefined, localeForBot(APP_ID));
    expect(JSON.stringify(replySpy.mock.calls)).toContain(expectedBusy);
  });

  it('replies compact_busy and delivers nothing when the live screen is working', async () => {
    const { replySpy } = setupBot({ cliId: 'qodercli' });
    const ds = makeLiveSession('qodercli', { cliReady: true, lastScreenStatus: 'working' });
    registerDaemonSession(ds);

    const handled = await __testOnly_executeThreadSlash(threadSlashContext('om_chat_compact_busy2'));

    expect(handled).toBe(true);
    expect(ds.worker!.send).not.toHaveBeenCalled();
    const expectedBusy = translate('card.action.compact_busy', undefined, localeForBot(APP_ID));
    expect(JSON.stringify(replySpy.mock.calls)).toContain(expectedBusy);
  });

  it('does not let a /compact\\n/compact runtime cascade bypass the busy guard', async () => {
    const { replySpy } = setupBot({ cliId: 'qodercli' });
    const ds = makeLiveSession('qodercli', { cliReady: false });
    registerDaemonSession(ds);

    const handled = await __testOnly_executeThreadSlash(
      threadSlashContext('om_chat_compact_cascade_busy', '/compact\n/compact'),
    );

    expect(handled).toBe(true);
    // The cascade must be rejected before runPassthroughCascade submits any item.
    expect(ds.worker!.send).not.toHaveBeenCalled();
    const expectedBusy = translate('card.action.compact_busy', undefined, localeForBot(APP_ID));
    expect(JSON.stringify(replySpy.mock.calls)).toContain(expectedBusy);
  });

  it('refuses the second compact when the first cascade compact stays busy and settlement times out', async () => {
    const { replySpy } = setupBot({ cliId: 'qodercli' });
    // Entry state is ready + idle so the pre-flight guard passes; the first
    // delivery fences cliReady=false (production behavior in
    // deliverPassthroughToExistingSession), which makes the next idle wait /
    // settle path time out under the shrunk cascade timing.
    const ds = makeLiveSession('qodercli', { cliReady: true, lastScreenStatus: 'idle' });
    registerDaemonSession(ds);

    const savedTiming = {
      idleTimeoutMs: cascadeTiming.idleTimeoutMs,
      pollMs: cascadeTiming.pollMs,
      busyGraceMs: cascadeTiming.busyGraceMs,
    };
    cascadeTiming.idleTimeoutMs = 40;
    cascadeTiming.pollMs = 5;
    cascadeTiming.busyGraceMs = 10;
    const compactBusyText = translate('card.action.compact_busy', undefined, localeForBot(APP_ID));
    const sendMock = ds.worker!.send as ReturnType<typeof vi.fn>;
    try {
      const handled = await __testOnly_executeThreadSlash(
        threadSlashContext('om_chat_compact_cascade_timeout', '/compact\n/compact'),
      );
      expect(handled).toBe(true);

      // Wait for the detached cascade to reach its terminal decision: either
      // the buggy path submits the second compact (send count 2) or the fixed
      // per-item guard emits compact_busy after the first delivery.
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const replies = JSON.stringify(replySpy.mock.calls);
        if (sendMock.mock.calls.length >= 2 || replies.includes(compactBusyText)) break;
        await new Promise(resolve => setTimeout(resolve, 20));
      }

      // Exactly one compact may be submitted: the first item only. The second
      // must be re-checked at its actual delivery point on the timeout path.
      expect(sendMock).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(replySpy.mock.calls)).toContain(compactBusyText);
    } finally {
      Object.assign(cascadeTiming, savedTiming);
    }
  });

  it('routes an idle ready qoder session through the real thread entry and fences cliReady', async () => {
    setupBot({ cliId: 'qodercli' });
    const ds = makeLiveSession('qodercli', { cliReady: true, lastScreenStatus: 'idle' });
    registerDaemonSession(ds);

    const handled = await __testOnly_executeThreadSlash(threadSlashContext('om_chat_compact_idle'));

    expect(handled).toBe(true);
    expect(ds.cliReady).toBe(false);
    expect(ds.worker!.send).toHaveBeenCalledTimes(1);
    const payload = (ds.worker!.send as ReturnType<typeof vi.fn>).mock.calls[0]![0] as {
      type: string; content: string; turnId?: string;
    };
    expect(payload).toMatchObject({ type: 'raw_input', content: '/compact', turnId: 'om_chat_compact_idle' });
    expect(payload.content).not.toContain('<sender>');
    expect(payload.content).not.toContain('<user_message>');
  });
});

describe('compact command-family matching for parameterized /compact', () => {
  it('recognizes /compact with instructions and whitespace/case variants without prefix false positives', () => {
    expect(isCompactCommandContent('/compact')).toBe(true);
    expect(isCompactCommandContent('  /compact  ')).toBe(true);
    expect(isCompactCommandContent('/compact focus on auth changes')).toBe(true);
    expect(isCompactCommandContent('/COMPACT focus')).toBe(true);
    expect(isCompactCommandContent('/compact\tnow')).toBe(true);
    // First-token family match must not swallow look-alike commands.
    expect(isCompactCommandContent('/compactness')).toBe(false);
    expect(isCompactCommandContent('/compact-now')).toBe(false);
    expect(isCompactCommandContent('/clear')).toBe(false);
    expect(isCompactCommandContent('')).toBe(false);
    expect(isCompactCommandContent(undefined)).toBe(false);
    expect(isCompactCommandContent(null)).toBe(false);
  });

  it('makes prompt-ready suppression count a queued parameterized compact', () => {
    expect(minimaxCompactQueueSuppressesPromptReady('qodercli', [{ content: '/compact focus on auth' }])).toBe(true);
    expect(minimaxCompactQueueSuppressesPromptReady('qodercli', [
      { content: '/compact' },
      { content: '/clear' },
    ])).toBe(true);
    expect(minimaxCompactQueueSuppressesPromptReady('atomcode', [{ content: '  /compact instructions  ' }])).toBe(true);
    expect(minimaxCompactQueueSuppressesPromptReady('qodercli', [{ content: '/clear' }])).toBe(false);
    // The CLI scoping of the suppression gate is unchanged.
    expect(minimaxCompactQueueSuppressesPromptReady('claude-code', [{ content: '/compact x' }])).toBe(false);
  });

  it('holds a parameterized compact in deliverRawInput when the runner is not prompt-ready', async () => {
    const written: string[] = [];
    const backend = { write: vi.fn((bytes: string) => { written.push(bytes); return true; }) };
    const adapter = createQodercliAdapter('/not-executed');
    expect(adapter.runnerFramedInput).toBe(true);
    const pendingRawInputs: Array<{ content: string; turnId?: string }> = [];

    class SubmissionWriteError extends Error {
      constructor(
        message: string,
        readonly recoveryFailureReason?: string,
        readonly submissionStarted = true,
        readonly runnerGenerationUnsafe = false,
      ) { super(message); }
    }

    const scope: Record<string, any> = {
      cliAdapter: adapter,
      SubmissionWriteError,
      commandLineWriteTail: Promise.resolve(),
      commandLineWritesPending: 0,
      backend,
      lastInitConfig: { cliId: 'qodercli', adoptMode: false },
      isPromptReady: false,
      isFlushing: false,
      cliRestartInProgress: false,
      currentBotmuxTurnId: undefined,
      pendingRawInputs,
      captureRevision: 0,
      captureIdentityAnnounced: false,
      renderer: undefined,
      usageLimitTracker: { beginTurn() {} },
      currentUsageLimitSnapshot: () => undefined,
      applyMojoLivePatch() {},
      tmuxScrolledHalfPages: 0,
      traexAutoModelController: undefined,
      activeTurnAuthority: { inheritOrStartControl: () => true },
      setCaptureIdentity: (id: string) => { scope.currentBotmuxTurnId = id; },
      markTurnRetired() {},
      markTurnExecutionStart() {},
      stampMojoTurnMark() {},
      writeCliPidMarker() {},
      publishSandboxRelayCapability() {},
      claudeBtwQuestion: () => undefined,
      classifyRawDispatchFailure,
      isWorkflowWorker: () => false,
      claudeSwitchKindForCommand,
      disarmSwitchConfirm() {},
      disarmBtwCapture() {},
      emitTurnTerminal() {},
      send() {},
      sendFatalWorkerErrorAndExit: async () => {},
      finalizeRawCommandDelivery,
      flushPending: async () => {},
      idleDetector: { reset() {} },
      log() {},
      t: (s: string) => s,
      cliName: () => 'Qoder CLI',
    };
    for (const name of ['sendRawCommandLine', 'runAmbiguousSubmissionTransaction', 'sendRawCommandLineWithRecoveryFence', 'deliverRawInput']) {
      scope[name] = loadWorkerFunction(name, scope);
    }

    await scope.deliverRawInput({ type: 'raw_input', content: '/compact focus on auth changes', turnId: 'qoder-compact-args-turn' });

    // The readiness hold must queue the invocation instead of writing the frame
    // into a runner that has not announced a ready prompt.
    expect(written).toHaveLength(0);
    expect(pendingRawInputs).toHaveLength(1);
    expect(pendingRawInputs[0]!.content).toBe('/compact focus on auth changes');
  });
});
