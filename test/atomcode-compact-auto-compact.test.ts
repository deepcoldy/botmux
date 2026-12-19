import { execFileSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __testOnly_resetBotRegistry, getBot, registerBot } from '../src/bot-registry.js';
import { createAtomcodeAdapter } from '../src/adapters/cli/atomcode.js';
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
import {
  getDaemonSessionUsageSnapshot,
  setActiveSessionsRegistry,
  stampIdleSinceAt,
} from '../src/core/worker-pool.js';
import {
  __testOnly_autoCompactSnapshot as autoCompactSnapshot,
  __testOnly_deliverPassthroughToExistingSession as deliverPassthrough,
  __testOnly_activeSessions,
  __testOnly_executeThreadSlash,
  type ThreadSlashContext,
} from '../src/daemon.js';
import * as sessionStore from '../src/services/session-store.js';
import { __resetTranscriptResolverCacheForTest } from '../src/services/transcript-resolver.js';
import { contextPercentUsed } from '../src/im/lark/md-card.js';
import { claudeSwitchKindForCommand } from '../src/utils/claude-switch-confirm.js';
import type { ScreenRow } from '../src/utils/terminal-cells.js';
import { spawnTsScript } from './helpers/ts-runner.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const APP_ID = 'app-atomcode-compact';
const NATIVE_ID = '768dcd96-0438-470a-a4f8-557d90bf450b';
const WIRE_ID = `acp-${NATIVE_ID}`;
const BUCKET = '1df654cc66e2728f';

function findRealAtomcodeBin(): string | undefined {
  try {
    const bin = execFileSync('which', ['atomcode'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return bin || undefined;
  } catch {
    return undefined;
  }
}

const REAL_ATOMCODE_BIN = findRealAtomcodeBin();

function setupBot(overrides: {
  cliId?: string;
  customPassthroughCommands?: string[];
  disabledPassthroughCommands?: string[];
  env?: Record<string, string>;
} = {}) {
  __testOnly_resetBotRegistry();
  registerBot({
    larkAppId: APP_ID,
    larkAppSecret: 'secret-fixture',
    cliId: (overrides.cliId ?? 'atomcode') as any,
    lang: 'en',
    customPassthroughCommands: overrides.customPassthroughCommands,
    disabledPassthroughCommands: overrides.disabledPassthroughCommands,
    env: overrides.env,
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
  cliId = 'atomcode',
  overrides: {
    backendType?: string;
    cliReady?: boolean;
    cliSessionId?: string;
    workingDir?: string;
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
      chatId: 'oc_atomcode_compact',
      rootMessageId: 'om_root_atomcode',
      title: 'atomcode-compact-test',
      status: 'active',
      createdAt: new Date().toISOString(),
      scope: 'thread',
      chatType: 'group',
      larkAppId: APP_ID,
      ownerOpenId: 'ou_owner',
      workingDir: overrides.workingDir ?? '/tmp',
      cliId,
      cliSessionId: overrides.cliSessionId,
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
    chatId: 'oc_atomcode_compact',
    chatType: 'group',
    scope: 'thread',
    spawnedAt: Date.now(),
    lastMessageAt: Date.now(),
    hasHistory: true,
    workingDir: overrides.workingDir ?? '/tmp',
    lastScreenStatus: overrides.lastScreenStatus ?? 'idle',
  } as unknown as DaemonSession;
  setActiveSessionsRegistry(new Map([[sessionKey('om_root_atomcode', ds.larkAppId), ds]]));
  return ds;
}

function cellsOf(text: string): ScreenRow[] {
  return text.split('\n').map(line => Array.from(line).map(ch => ({ ch, dim: false, inverse: false })));
}

function rendererShowing(text: string) {
  return { viewportCells: vi.fn(() => cellsOf(text)), xterm: { cols: 160, rows: 50 } };
}

describe('AtomCode chat /compact routing & framed bare delivery', () => {
  beforeEach(() => {
    vi.spyOn(sessionStore, 'updateSession').mockImplementation(() => undefined as any);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setActiveSessionsRegistry(new Map());
    __testOnly_resetBotRegistry();
  });

  it('keeps atomcode in NO_RAW_PASSTHROUGH_CLI_IDS while exposing ONLY /compact via narrow framed passthrough', () => {
    setupBot({
      cliId: 'atomcode',
      customPassthroughCommands: ['/custom-cmd', '/usage'],
    });
    expect(cliHasNoRawPassthroughSurface('atomcode')).toBe(true);
    expect(cliSupportsCompactAction('atomcode')).toBe(true);
    expect(narrowFramedPassthroughCommands('atomcode')).toEqual(['/compact']);
    expect(narrowFramedPassthroughCommands('minimax')).toEqual([]);
    expect(narrowFramedPassthroughCommands('codex-app')).toEqual(['/compact']);
    expect(narrowFramedPassthroughCommands('dsh')).toEqual([]);
    expect(narrowFramedPassthroughCommands('riff')).toEqual([]);

    const passthrough = resolvePassthroughCommands(APP_ID, 'atomcode');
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
  });

  it('routes chat /compact (with or without focus instructions) as passthrough while keeping non-compact slash commands off passthrough', () => {
    setupBot({ cliId: 'atomcode' });
    const passthrough = resolvePassthroughCommands(APP_ID, 'atomcode');

    expect(classifySlash({
      cliId: 'atomcode',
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
      cliId: 'atomcode',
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
      cliId: 'atomcode',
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
        cliId: 'atomcode',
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

  it('delivers bare /compact and /compact <focus> to the AtomCode worker without BotMux XML envelope and fences cliReady', () => {
    setupBot({ cliId: 'atomcode' });
    const ds = makeLiveSession('atomcode');

    const accepted = deliverPassthrough(ds, '/compact', '/compact focus on auth', 'om_root_atomcode', APP_ID, {
      messageId: 'om_chat_compact_1',
      replyRootId: 'om_root_atomcode',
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
      content: '/compact focus on auth',
      turnId: 'om_chat_compact_1',
    });
    expect(payload.content).not.toContain('<sender>');
    expect(payload.content).not.toContain('<user_message>');
  });

  it('honors bot disabledPassthroughCommands deny-wins for atomcode /compact', () => {
    setupBot({ cliId: 'atomcode', disabledPassthroughCommands: ['/compact'] });
    expect(resolvePassthroughCommands(APP_ID, 'atomcode').has('/compact')).toBe(false);

    const ds = makeLiveSession('atomcode');
    const accepted = deliverPassthrough(ds, '/compact', '/compact', 'om_root_atomcode', APP_ID, {
      messageId: 'om_chat_compact_disabled',
      replyRootId: 'om_root_atomcode',
      senderOpenId: 'ou_owner',
      senderIsBot: false,
      substitute: false,
    });
    expect(accepted).toBe(false);
    expect(ds.worker!.send).not.toHaveBeenCalled();
  });

  it('frames bare /compact through AtomCode adapter deliverRawInput without XML wrapping and holds parameterized /compact when busy', async () => {
    const written: string[] = [];
    const backend = { write: vi.fn((bytes: string) => { written.push(bytes); return true; }) };
    const adapter = createAtomcodeAdapter('/not-executed');
    expect(adapter.runnerFramedInput).toBe(true);

    class SubmissionWriteError extends Error {
      constructor(message: string, readonly recoveryFailureReason?: string,
        readonly submissionStarted = true, readonly runnerGenerationUnsafe = false) { super(message); }
    }
    const pendingRawInputs: Array<{ content: string; turnId?: string }> = [];
    const scope: Record<string, any> = {
      cliAdapter: adapter,
      SubmissionWriteError,
      commandLineWriteTail: Promise.resolve(),
      commandLineWritesPending: 0,
      backend,
      lastInitConfig: { cliId: 'atomcode', adoptMode: false },
      isPromptReady: true,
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
      cliName: () => 'AtomCode',
    };
    for (const name of ['sendRawCommandLine', 'runAmbiguousSubmissionTransaction', 'sendRawCommandLineWithRecoveryFence', 'deliverRawInput']) {
      scope[name] = loadWorkerFunction(name, scope);
    }

    await scope.deliverRawInput({ type: 'raw_input', content: '/compact', turnId: 'atomcode-compact-turn' });
    expect(written).toHaveLength(1);
    const prefix = '::botmux-atomcode:';
    expect(written[0].startsWith(prefix)).toBe(true);
    const frame = JSON.parse(Buffer.from(written[0].slice(prefix.length).replace(/\r?\n?$/, ''), 'base64').toString('utf8'));
    expect(frame).toEqual({
      type: 'message',
      content: '/compact',
      replyTurnId: 'atomcode-compact-turn',
    });

    // When not prompt-ready, parameterized /compact is queued rather than written.
    scope.isPromptReady = false;
    await scope.deliverRawInput({ type: 'raw_input', content: '/compact focus on auth', turnId: 'atomcode-compact-args-turn' });
    expect(written).toHaveLength(1);
    expect(pendingRawInputs).toHaveLength(1);
    expect(pendingRawInputs[0]!.content).toBe('/compact focus on auth');
    expect(minimaxCompactQueueSuppressesPromptReady('atomcode', pendingRawInputs)).toBe(true);
    expect(isCompactCommandContent('/compact focus on auth')).toBe(true);
  });
});

describe('AtomCode threshold & idle auto-compact support (with real .index usage)', () => {
  let tempRoot: string | undefined;
  let prevAtomcodeHome: string | undefined;

  beforeEach(() => {
    prevAtomcodeHome = process.env.ATOMCODE_HOME;
    vi.spyOn(sessionStore, 'updateSession').mockImplementation(() => undefined as any);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (prevAtomcodeHome === undefined) delete process.env.ATOMCODE_HOME;
    else process.env.ATOMCODE_HOME = prevAtomcodeHome;
    __resetTranscriptResolverCacheForTest();
    setActiveSessionsRegistry(new Map());
    __testOnly_resetBotRegistry();
    if (tempRoot) {
      rmSync(tempRoot, { recursive: true, force: true });
      tempRoot = undefined;
    }
  });

  it('enables supportsNativeAutoCompact and supportsNativeAutoCompactRuntime for atomcode across local backends', () => {
    expect(supportsNativeAutoCompact('atomcode')).toBe(true);
    expect(supportsNativeAutoCompact('qodercli')).toBe(true);
    expect(supportsNativeAutoCompact('claude-code')).toBe(true);
    expect(supportsNativeAutoCompact('codex')).toBe(true);
    expect(supportsNativeAutoCompact('minimax')).toBe(false);
    expect(supportsNativeAutoCompact('codex-app')).toBe(true);

    for (const backendType of ['pty', 'tmux', 'hc', 'zmx', undefined]) {
      expect(supportsNativeAutoCompactRuntime('atomcode', backendType, false)).toBe(true);
    }
    expect(supportsNativeAutoCompactRuntime('minimax', 'pty', false)).toBe(false);
  });

  it('evaluates autoCompactSnapshot.supportsCompact to true for atomcode (and false when bot-disabled or remote-runner)', () => {
    setupBot({ cliId: 'atomcode' });
    const atomDs = makeLiveSession('atomcode', { backendType: 'pty' });
    const snap = autoCompactSnapshot(atomDs);
    expect(snap.supportsCompact).toBe(true);
    expect(autoCompactBlockers(snap)).toEqual([]);
    expect(isAutoCompactEligible(snap)).toBe(true);

    // Remote-runner backend is still blocked even for atomcode.
    const remoteAtom = makeLiveSession('atomcode', { backendType: 'remote-runner' });
    const remoteSnap = autoCompactSnapshot(remoteAtom);
    expect(remoteSnap.remoteRunner).toBe(true);
    expect(autoCompactBlockers(remoteSnap)).toContain('remote_runner');
    expect(isAutoCompactEligible(remoteSnap)).toBe(false);

    // Explicit bot blacklist disables atomcode auto-compact too.
    setupBot({ cliId: 'atomcode', disabledPassthroughCommands: ['/compact'] });
    const disabledSnap = autoCompactSnapshot(atomDs);
    expect(disabledSnap.supportsCompact).toBe(false);
    expect(autoCompactBlockers(disabledSnap)).toContain('compact_unsupported');
  });

  it('reads autoCompactPercent from real AtomCode .index usage and fires idle auto-compact sweep cleanly', () => {
    expect(supportsIdleAutoCompact({
      cliId: 'atomcode',
      backendType: 'pty',
      codexRpcInput: false,
      adopted: false,
      headless: false,
      vcMeetingReceiver: false,
    })).toBe(true);
    expect(supportsIdleAutoCompact({
      cliId: 'atomcode',
      backendType: 'tmux',
      codexRpcInput: false,
      adopted: false,
      headless: false,
      vcMeetingReceiver: false,
    })).toBe(true);
    expect(supportsIdleAutoCompact({
      cliId: 'atomcode',
      backendType: 'remote-runner',
      codexRpcInput: false,
      adopted: false,
      headless: false,
      vcMeetingReceiver: false,
    })).toBe(false);
    expect(supportsIdleAutoCompact({
      cliId: 'atomcode',
      backendType: 'pty',
      codexRpcInput: false,
      adopted: true,
      headless: false,
      vcMeetingReceiver: false,
    })).toBe(false);

    // Write a real isolated AtomCode .index file and verify daemon usage -> contextPercentUsed.
    tempRoot = mkdtempSync(join(tmpdir(), 'botmux-atomcode-auto-compact-usage-'));
    const sessionDir = join(tempRoot, 'sessions', BUCKET);
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(sessionDir, `${NATIVE_ID}.index`), JSON.stringify({
      v: 1,
      id: NATIVE_ID,
      working_dir: '/tmp/atomcode-proj',
      turn_count: 1,
      turn_stats: [
        {
          turn_id: 1,
          round_count: 1,
          tool_call_count: 0,
          total_tokens: 160_000,
          errored: false,
          used_tokens: 160_000,
          ctx_window: 200_000,
          model_usage: [
            {
              provider_id: 'AtomGit-test',
              model_id: 'test-model',
              tokens: { input: 40_000, output: 1_000, cached_input: 120_000 },
            },
          ],
        },
      ],
    }));
    process.env.ATOMCODE_HOME = tempRoot;
    __resetTranscriptResolverCacheForTest();

    setupBot({ cliId: 'atomcode', env: { ATOMCODE_HOME: tempRoot } });
    const MIN = 60_000;
    const T0 = Date.UTC(2026, 10, 2, 1, 0, 0);
    const ds = makeLiveSession('atomcode', {
      backendType: 'pty',
      cliSessionId: WIRE_ID,
      workingDir: '/tmp/atomcode-proj',
      lastScreenStatus: 'working',
    });

    const usageSnapshot = getDaemonSessionUsageSnapshot(ds, 'atomcode', { fresh: true });
    expect(usageSnapshot.context).toEqual({
      usedTokens: 160_000,
      windowTokens: 200_000,
      percentUsed: 80,
    });
    expect(contextPercentUsed(usageSnapshot)).toBe(80);

    applyIdleAutoCompactSetting(ds.session, { enabled: true });
    noteIdleAutoCompactTurnStarted(ds, 'om_atomcode_turn_1', T0 - 2 * MIN);
    ds.idleAutoCompactArm!.busy = true;
    const prev = ds.lastScreenStatus;
    ds.lastScreenStatus = 'idle';
    stampIdleSinceAt(ds, prev, T0);

    const compact = vi.fn((session: DaemonSession, turnId: string) => {
      noteIdleAutoCompactTurnStarted(session, turnId);
      return true;
    });
    const notify = vi.fn();
    const sent = runIdleAutoCompactSweep([ds], {
      now: () => T0 + IDLE_AUTO_COMPACT_DEFAULT_MINUTES * MIN,
      supported: session => supportsIdleAutoCompact({
        cliId: session.session.cliId ?? 'atomcode',
        backendType: session.initConfig?.backendType ?? session.session.backendType,
        codexRpcInput: false,
        adopted: false,
        headless: false,
        vcMeetingReceiver: false,
      }),
      blockers: session => autoCompactBlockers(autoCompactSnapshot(session)),
      contextTokens: () => usageSnapshot.context?.usedTokens,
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
      contextTokens: () => usageSnapshot.context?.usedTokens,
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

describe('unattendedRawInputRefusal for AtomCode framed runner', () => {
  const RULE = '─'.repeat(80);
  const COMPOSER = [RULE, '❯ ', RULE].join('\n');

  function workerGateHarness(overrides: Record<string, unknown> = {}) {
    const scope: Record<string, any> = {
      renderer: rendererShowing(COMPOSER),
      backendScreenEvidenceIsAuthoritativeForMutation: () => true,
      readUnattendedComposerScreen,
      webResizedBackendGrid: undefined,
      promptCacheKeepaliveRefusal,
      backend: {},
      cliAdapter: createAtomcodeAdapter('/not-executed'),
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
      lastInitConfig: { cliId: 'atomcode' },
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

  it('allows AtomCode framed runner when idle with requireSafeComposer even without TUI screen evidence', () => {
    const renderer = rendererShowing('arbitrary non-composer output');
    const { refuse } = workerGateHarness({
      renderer,
      backendScreenEvidenceIsAuthoritativeForMutation: () => false,
    });
    expect(refuse({ type: 'raw_input', turnId: 'auto-compact:a1', requireSafeComposer: true })).toBeUndefined();
    expect(renderer.viewportCells).not.toHaveBeenCalled();

    expect(workerGateHarness({
      renderer: undefined,
      backendScreenEvidenceIsAuthoritativeForMutation: () => false,
    }).refuse({ type: 'raw_input', turnId: 'auto-compact:idle:a2', requireSafeComposer: true })).toBeUndefined();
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
  ] as const)('still refuses AtomCode framed runner on %s', (_label, override, expected) => {
    const { refuse } = workerGateHarness({
      renderer: undefined,
      backendScreenEvidenceIsAuthoritativeForMutation: () => false,
      ...override,
    });
    expect(refuse({ type: 'raw_input', turnId: 'auto-compact:a3', requireSafeComposer: true })).toBe(expected);
  });
});

describe('executeThreadSlash AtomCode chat /compact guard wiring', () => {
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
        chatId: 'oc_atomcode_compact',
        messageId,
        chatType: 'group',
        scope: 'thread',
        anchor: 'om_root_atomcode',
        larkAppId: APP_ID,
      } as ThreadSlashContext['ctx'],
      data: {
        sender: { sender_id: { open_id: 'ou_owner' }, sender_type: 'user' },
        message: {
          message_id: messageId,
          chat_id: 'oc_atomcode_compact',
          chat_type: 'group',
          message_type: 'text',
          content: JSON.stringify({ text }),
        },
      },
      larkAppId: APP_ID,
      scope: 'thread',
      anchor: 'om_root_atomcode',
      replyRootId: 'om_root_atomcode',
      parsed: { messageId, content: text, senderId: 'ou_owner', mentions: [] } as ThreadSlashContext['parsed'],
      resources: [],
      cmdContent: text,
      routingChatId: 'oc_atomcode_compact',
      chatType: 'group',
      chatId: 'oc_atomcode_compact',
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
    __testOnly_activeSessions.set(sessionKey('om_root_atomcode', APP_ID), ds);
  }

  it('replies compact_busy and delivers nothing when cliReady is false (bare and parameterized /compact)', async () => {
    const { replySpy } = setupBot({ cliId: 'atomcode' });
    const ds = makeLiveSession('atomcode', { cliReady: false });
    registerDaemonSession(ds);

    const expectedBusy = translate('card.action.compact_busy', undefined, localeForBot(APP_ID));

    const handledBare = await __testOnly_executeThreadSlash(threadSlashContext('om_atom_compact_busy1', '/compact'));
    expect(handledBare).toBe(true);
    expect(ds.worker!.send).not.toHaveBeenCalled();
    expect(JSON.stringify(replySpy.mock.calls)).toContain(expectedBusy);

    replySpy.mockClear();
    const handledArgs = await __testOnly_executeThreadSlash(
      threadSlashContext('om_atom_compact_busy_args', '/compact focus on auth'),
    );
    expect(handledArgs).toBe(true);
    expect(ds.worker!.send).not.toHaveBeenCalled();
    expect(JSON.stringify(replySpy.mock.calls)).toContain(expectedBusy);
  });

  it('replies compact_busy and delivers nothing when the live screen is working', async () => {
    const { replySpy } = setupBot({ cliId: 'atomcode' });
    const ds = makeLiveSession('atomcode', { cliReady: true, lastScreenStatus: 'working' });
    registerDaemonSession(ds);

    const handled = await __testOnly_executeThreadSlash(threadSlashContext('om_atom_compact_busy2'));

    expect(handled).toBe(true);
    expect(ds.worker!.send).not.toHaveBeenCalled();
    const expectedBusy = translate('card.action.compact_busy', undefined, localeForBot(APP_ID));
    expect(JSON.stringify(replySpy.mock.calls)).toContain(expectedBusy);
  });

  it('does not let a /compact\\n/compact runtime cascade bypass the busy guard', async () => {
    const { replySpy } = setupBot({ cliId: 'atomcode' });
    const ds = makeLiveSession('atomcode', { cliReady: false });
    registerDaemonSession(ds);

    const handled = await __testOnly_executeThreadSlash(
      threadSlashContext('om_atom_compact_cascade_busy', '/compact\n/compact'),
    );

    expect(handled).toBe(true);
    expect(ds.worker!.send).not.toHaveBeenCalled();
    const expectedBusy = translate('card.action.compact_busy', undefined, localeForBot(APP_ID));
    expect(JSON.stringify(replySpy.mock.calls)).toContain(expectedBusy);
  });

  it('refuses the second compact when the first cascade compact stays busy and settlement times out', async () => {
    const { replySpy } = setupBot({ cliId: 'atomcode' });
    const ds = makeLiveSession('atomcode', { cliReady: true, lastScreenStatus: 'idle' });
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
        threadSlashContext('om_atom_compact_cascade_timeout', '/compact\n/compact'),
      );
      expect(handled).toBe(true);

      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const replies = JSON.stringify(replySpy.mock.calls);
        if (sendMock.mock.calls.length >= 2 || replies.includes(compactBusyText)) break;
        await new Promise(resolve => setTimeout(resolve, 20));
      }

      expect(sendMock).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(replySpy.mock.calls)).toContain(compactBusyText);
    } finally {
      Object.assign(cascadeTiming, savedTiming);
    }
  });

  it('resolves the cascade busy guard from bot config when a legacy session has no cliId', async () => {
    const { replySpy } = setupBot({ cliId: 'atomcode' });
    const ds = makeLiveSession('atomcode', { cliReady: true, lastScreenStatus: 'idle' });
    // A legacy/restored session can lack both the launch snapshot and session cliId;
    // the cascade's per-item re-check must still resolve AtomCode from bot config,
    // matching the entry preflight and the delivery fence fallback.
    (ds.session as { cliId?: string }).cliId = undefined;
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
        threadSlashContext('om_atom_compact_cascade_nocliid', '/compact\n/compact'),
      );
      expect(handled).toBe(true);

      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const replies = JSON.stringify(replySpy.mock.calls);
        if (sendMock.mock.calls.length >= 2 || replies.includes(compactBusyText)) break;
        await new Promise(resolve => setTimeout(resolve, 20));
      }

      expect(sendMock).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(replySpy.mock.calls)).toContain(compactBusyText);
    } finally {
      Object.assign(cascadeTiming, savedTiming);
    }
  });

  it('routes an idle ready atomcode session through the real thread entry and fences cliReady', async () => {
    setupBot({ cliId: 'atomcode' });
    const ds = makeLiveSession('atomcode', { cliReady: true, lastScreenStatus: 'idle' });
    registerDaemonSession(ds);

    const handled = await __testOnly_executeThreadSlash(threadSlashContext('om_atom_compact_idle'));

    expect(handled).toBe(true);
    expect(ds.cliReady).toBe(false);
    expect(ds.worker!.send).toHaveBeenCalledTimes(1);
    const payload = (ds.worker!.send as ReturnType<typeof vi.fn>).mock.calls[0]![0] as {
      type: string; content: string; turnId?: string;
    };
    expect(payload).toMatchObject({ type: 'raw_input', content: '/compact', turnId: 'om_atom_compact_idle' });
    expect(payload.content).not.toContain('<sender>');
    expect(payload.content).not.toContain('<user_message>');
  });
});

describe('Real atomcode-runner.ts + real atomcode acp /compact E2E', () => {
  const roots: string[] = [];
  const children: ChildProcessWithoutNullStreams[] = [];

  afterEach(async () => {
    for (const child of children.splice(0)) {
      if (child.exitCode === null && child.signalCode === null) {
        const closed = new Promise<void>(r => child.once('close', () => r()));
        child.kill('SIGTERM');
        const forceKill = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        }, 3_000);
        forceKill.unref?.();
        await closed;
        clearTimeout(forceKill);
      }
    }
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  }, 15_000);

  it.skipIf(!REAL_ATOMCODE_BIN)(
    'executes bare /compact and parameterized /compact through real atomcode-runner.ts and real atomcode acp in an isolated temp ATOMCODE_HOME',
    async () => {
      const tempHome = mkdtempSync(join(tmpdir(), 'botmux-atomcode-real-home-'));
      const tempCwd = mkdtempSync(join(tmpdir(), 'botmux-atomcode-real-cwd-'));
      roots.push(tempHome, tempCwd);

      const child = spawnTsScript(
        resolve('src/atomcode-runner.ts'),
        [
          '--atomcode-bin', REAL_ATOMCODE_BIN!,
          '--data-dir', tempHome,
          '--cwd', tempCwd,
          '--idle-timeout-ms', '5000',
        ],
        {
          env: {
            ...process.env,
            ATOMCODE_HOME: tempHome,
          },
        },
      ) as ChildProcessWithoutNullStreams;
      children.push(child);

      let stdout = '';
      let stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
      child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });

      const markers = () => [...stdout.matchAll(/\x1b\]777;botmux:(\w+):([A-Za-z0-9+/=]+)\x07/g)]
        .map(m => ({ kind: m[1], payload: JSON.parse(Buffer.from(m[2], 'base64').toString('utf8')) }));

      const waitFor = async (label: string, check: () => boolean, timeoutMs = 20_000) => {
        const deadline = Date.now() + timeoutMs;
        while (!check()) {
          if (Date.now() > deadline) {
            throw new Error(`timed out waiting for ${label}; stdout=${stdout.slice(-1000)} stderr=${stderr.slice(-1000)}`);
          }
          await new Promise(r => setTimeout(r, 30));
        }
      };

      const sendFrame = (content: string, replyTurnId: string) => {
        const encoded = Buffer.from(JSON.stringify({
          type: 'message',
          content,
          replyTurnId,
        })).toString('base64');
        child.stdin.write(`::botmux-atomcode:${encoded}\n`);
      };

      await waitFor('runner ready prompt', () => /^›$/m.test(stdout));

      // 1. Bare /compact framed message
      sendFrame('/compact', 'real-atomcode-compact-bare');
      await waitFor(
        'bare /compact final marker',
        () => markers().some(m => m.kind === 'final' && m.payload.turnId === 'real-atomcode-compact-bare'),
      );
      const bareFinal = markers().find(m => m.kind === 'final' && m.payload.turnId === 'real-atomcode-compact-bare')?.payload;
      expect(bareFinal?.errorCode).toBeUndefined();
      expect(String(bareFinal?.content ?? '')).toMatch(/compact/i);
      expect(String(bareFinal?.content ?? '')).not.toContain('<sender>');
      expect(String(bareFinal?.content ?? '')).not.toContain('<user_message>');

      // Thread marker should carry the real ACP session ID.
      const threadMarker = markers().find(m => m.kind === 'thread')?.payload;
      expect(typeof threadMarker?.threadId).toBe('string');
      expect(threadMarker.threadId.length).toBeGreaterThan(0);

      // 2. Parameterized /compact <focus> framed message on the same warm ACP session
      sendFrame('/compact focus on auth changes', 'real-atomcode-compact-args');
      await waitFor(
        'parameterized /compact final marker',
        () => markers().some(m => m.kind === 'final' && m.payload.turnId === 'real-atomcode-compact-args'),
      );
      const argsFinal = markers().find(m => m.kind === 'final' && m.payload.turnId === 'real-atomcode-compact-args')?.payload;
      expect(argsFinal?.errorCode).toBeUndefined();
      expect(String(argsFinal?.content ?? '')).toMatch(/compact/i);

      // Runner settles back to idle prompt + OSC 7501 idle state.
      await waitFor(
        'idle program status after compact',
        () => stdout.lastIndexOf('\x1b]7501;state=idle:app=atomcode\x07')
          > stdout.lastIndexOf('\x1b]7501;state=working:app=atomcode\x07'),
      );

      // Confirm no unexpected crash (process still alive until graceful SIGTERM).
      expect(child.exitCode).toBeNull();
      expect(child.signalCode).toBeNull();
    },
    30_000,
  );
});
