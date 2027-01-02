import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { workerSubmitHarness } from './helpers/worker-submit-harness.js';
import { resolveDaemonCurrentExecution } from '../src/core/current-execution.js';
import { snapshotProcessIdentities } from '../src/core/current-actor-attestation.js';
import { cliIdForComm, findLaunchedCliPid, isNonInteractiveCodexArgv } from '../src/core/session-discovery.js';
import { isCriticalInterruptKey } from '../src/adapters/backend/critical-control-key.js';
import { hasEmptyCodexComposer, parseCodexEffortMenu } from '../src/utils/codex-effort-menu.js';
import { stripAnsiScreenText } from '../src/utils/idle-detector.js';
import { resolveCodexAppFinalTurnIdentity } from '../src/adapters/cli/codex-app-turn.js';
import { isCodexAppCliId } from '../src/adapters/cli/types.js';
import { normalizeFinalUsage } from '../src/services/codex-app-runner-protocol.js';
import { cursorChatIdFromTranscriptPath } from '../src/services/cursor-transcript.js';
import {
  BRIDGE_NO_REPLY_SENTINEL_LEGACY,
  BRIDGE_NOTHING_TO_SEND_SENTINEL,
  bridgePostText,
  stripTrailingBridgeSentinelLine,
} from '../src/services/bridge-fallback-gate.js';
import { appRunnerSilenceDisposition, runnerFinalOutcome } from '../src/services/runner-final-outcome.js';
import { isNativeGatewayCoreProcess } from '../src/core/runtime-mode.js';
import { InflightInputTracker } from '../src/core/inflight-input-tracker.js';
import type { CotEntry } from '../src/types.js';
import {
  inspectAntigravityAccounts,
  saveAntigravityAccount,
  useAntigravityAccount,
  type AntigravityAccountStoreOptions,
} from '../src/services/antigravity-accounts.js';
import { createUsageLimitTracker } from '../src/utils/usage-limit-tracker.js';
import { ClaudeModelRequestClock } from '../src/services/claude-transcript.js';
import { reconcileUsageLimitState } from '../src/utils/cli-usage-limit.js';
import { snapshotWithLatestRuntimeStatus } from '../src/utils/runtime-screen-status.js';
import {
  ANTIGRAVITY_QUOTA_HISTORY_LIMIT,
  isAntigravityReadyComposerScreen,
  isAntigravityWorkingScreen,
  rememberAntigravityQuota,
} from '../src/adapters/cli/antigravity.js';
import { classifyStuckPage, shouldHoldInputForStuckPage, StuckDetector } from '../src/utils/stuck-detector.js';
import { createClaudeCodeAdapter } from '../src/adapters/cli/claude-code.js';
import { isAllowedStuckKeySequence } from '../src/core/stuck-page-catalog.js';
import { WorkerSessionEventScope } from '../src/services/session-event-scope.js';

const tempDirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllTimers();
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('Codex execution root at ready and input boundaries', () => {
  function executionFixture(scope: Record<string, any>) {
    const procRoot = mkdtempSync(join(tmpdir(), 'codex-execution-root-'));
    tempDirs.push(procRoot);
    const proc = (pid: number, ppid: number, start: string) => {
      const tail = ['S', String(ppid), ...Array(17).fill('0'), start];
      mkdirSync(join(procRoot, String(pid)), { recursive: true });
      writeFileSync(join(procRoot, String(pid), 'stat'), `${pid} (test) ${tail.join(' ')}\n`);
    };
    proc(90, 1, '900');
    proc(100, 90, '1000');
    proc(200, 100, '1200');
    proc(210, 200, '1250');
    const ds: any = {
      session: { sessionId: 'session', status: 'active' },
      worker: { pid: 90, killed: false }, workerGeneration: 7,
      chatId: 'chat', larkAppId: 'app', initConfig: { apiOnly: false },
      localProcessAttestation: {
        backendType: 'pty', cliPid: 100, cliProcStart: '1000', workerGeneration: 7,
      },
      managedTurnOrigin: {
        capability: 'test-capability', turnId: 'delivery', callerOpenId: 'caller',
        preexistingProcessIdentities: snapshotProcessIdentities(100, procRoot),
      },
    };
    proc(220, 200, '1500');
    proc(211, 210, '1510');
    proc(230, 1, '1520');
    const verify = (pid = 220, procStart = '1500') => resolveDaemonCurrentExecution({
      sessionId: 'session', peer: { pid, procStart }, findSession: () => ds, procRoot,
    });
    const events: string[] = [];
    Object.assign(scope, {
      backend: { cliPid: 100, getChildPid: () => 100 },
      lastInitConfig: { cliId: 'codex' },
      lastSpawnCodexLauncherActive: true, lastSpawnCodexLauncherPid: 100,
      lastSpawnCodexExecutable: undefined, codexOwnershipAttestationPending: false,
      currentBotmuxTurnId: 'delivery', codexRpcEngine: undefined,
      effectiveBackendType: 'pty', currentCliCredentialIsolated: false,
      readComm: (pid: number) => pid === 200 ? 'codex' : 'node',
      readCmdline: () => ['/opt/codex'], isZombieProcess: () => false,
      cliIdForComm, isNonInteractiveCodexArgv, snapshotChildPids: () => () => [],
      findLaunchedCliPid: (pid: number) => findLaunchedCliPid(pid, 'codex', 6, {
        childrenOf: p => p === 100 ? [200] : [],
        commOf: p => p === 200 ? 'codex' : 'node',
        cmdlineOf: () => ['/opt/codex'], isZombie: () => false,
      }),
      readProcessStartIdentity: (pid: number) => pid === 200 ? '1200' : '1000',
      send: (msg: any) => {
        if (msg.type === 'local_process_attestation') {
          events.push(`root:${msg.cliPid}`);
          ds.localProcessAttestation = { ...msg, workerGeneration: 7 };
        }
      },
      publishSandboxRelayCapability: vi.fn(() => { events.push('origin'); return true; }),
      log: vi.fn(),
    });
    for (const name of ['codexProcessIsNativeLeaf', 'resolveCodexOwnershipPid',
      'publishLocalProcessAttestation', 'currentCodexObservedPid']) {
      scope[name] = loadWorkerFunction(name, scope);
    }
    return { verify, ds, events };
  }

  it('refreshes a late native root at readiness without waiting for history', () => {
    const scope: Record<string, any> = {
      traexFirstPromptViewportRejects: () => false,
      currentInputDeliveryQuarantine: () => null,
      currentPostTerminalInputFence: () => null,
      stopStructuredStartGraceRecheck: vi.fn(), isCodexAppCliId: () => false,
      probeStartupBlocker: () => true,
    };
    const { verify, events } = executionFixture(scope);
    expect(verify()).toBeNull();
    loadWorkerFunction<() => void>('markPromptReady', scope)();
    expect(events).toEqual(['root:200', 'origin']);
    expect(verify()).toMatchObject({ status: 'verified', turnId: 'delivery' });
    expect(verify(211, '1510')).toBeNull();
    expect(verify(230, '1520')).toBeNull();
    expect(verify(220, 'reused-pid')).toBeNull();
  });

  it.each([true, false])('refreshes before dequeue/first write even without a ready edge (ready=%s)', async ready => {
    const { scope, flush } = workerSubmitHarness();
    const { verify, events } = executionFixture(scope);
    scope.isPromptReady = ready;
    scope.codexBridgeFallbackActive = () => false;
    scope.stampMojoTurnMark = vi.fn();
    scope.deferTurnInputCommitUntilSubmission = () => false;
    scope.maybeQueuePostSubmitNativeSessionTitle = () => false;
    scope.cliAdapter.writeInput = vi.fn(async () => {
      events.push('write');
      expect(verify()).toMatchObject({ status: 'verified', turnId: 'delivery' });
      expect(verify(211, '1510')).toBeNull();
      return { submitted: true };
    });
    const take = scope.freshnessInputQueue.takeNormal;
    scope.freshnessInputQueue.takeNormal = () => {
      expect(verify()).toMatchObject({ status: 'verified' });
      events.push('dequeue');
      return take();
    };
    expect(verify()).toBeNull();
    await flush();
    expect(scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);
    expect(scope.pendingMessages).toEqual([]);
    expect(events.indexOf('root:200')).toBeLessThan(events.indexOf('origin'));
    expect(events.indexOf('origin')).toBeLessThan(events.indexOf('dequeue'));
    expect(events.indexOf('dequeue')).toBeLessThan(events.indexOf('write'));
  });

  it('does not refresh or dequeue while the generation is being replaced', async () => {
    const { scope, flush } = workerSubmitHarness();
    const { events } = executionFixture(scope);
    scope.cliRestartInProgress = true;
    await flush();
    expect(events).toEqual([]);
    expect(scope.pendingMessages).toHaveLength(1);
    expect(scope.cliAdapter.writeInput).not.toHaveBeenCalled();
  });

  it('keeps non-Codex submit paths independent of Codex discovery', async () => {
    const { scope, flush } = workerSubmitHarness();
    scope.currentCodexObservedPid = vi.fn(() => { throw new Error('wrong CLI'); });
    await flush();
    expect(scope.currentCodexObservedPid).not.toHaveBeenCalled();
    expect(scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);
  });
});

describe('Codex effort menu input ownership', () => {
  let cachedSf: ts.SourceFile | undefined;
  function evaluate<T>(name: string, state: Record<string, any>): T {
    cachedSf ??= ts.createSourceFile('worker.ts', readFileSync(new URL('../src/worker.ts', import.meta.url), 'utf8'),
      ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const declaration = cachedSf.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
    if (!declaration) throw new Error(`Missing worker function: ${name}`);
    const forkGate = cachedSf.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'nativeSessionForkPending');
    if (!forkGate) throw new Error('Missing native fork input gate');
    const code = ts.transpileModule(`${forkGate.getText(cachedSf)}\n${declaration.getText(cachedSf)}`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    }).outputText;
    return new Function('state', `with (state) { ${code}; return ${name}; }`)(state) as T;
  }

  it.each([
    { name: 'handleTuiKeys', args: [['Enter'], true] },
    { name: 'handleTuiTextInput', args: [['Enter'], 'user input'] },
    { name: 'handleTermAction', args: ['enter'] },
    { name: 'handleTermAction', args: ['ctrlc'] },
    { name: 'handleTermAction', args: ['esc'] },
  ])('$name ($args) never forwards input to a CLI replaced during menu cancellation', async ({ name, args }) => {
    let release!: () => void;
    const cancelled = new Promise<void>(resolve => { release = resolve; });
    const state: Record<string, any> = {
      activeTranscriptImagePurge: undefined,
      lastInitConfig: null,
      backend: {}, cliAdapter: {}, cliLifetimeNonce: 1, cliSpawnGeneration: 1,
      currentBotmuxTurnId: undefined, currentBotmuxDispatchAttempt: undefined,
      codexCliEffortOperation: {}, cancelCodexCliEffort: vi.fn(() => cancelled),
      effectiveBackendType: 'pty', isRemoteBackendType: () => false,
      isCriticalInterruptKey, traexQuotaPending: undefined, traexAutoModelController: null,
      stopHeldFailedTurnRewind: () => false,
    };
    state.discardScheduledBacklogForStop = loadWorkerFunction('discardScheduledBacklogForStop', state);
    const handler = evaluate<(...args: any[]) => Promise<unknown>>(name, state);
    const result = handler(...args);
    expect(state.cancelCodexCliEffort).toHaveBeenCalledOnce();
    state.backend = {};
    release();
    expect(await result).toBe(name === 'handleTermAction' ? undefined : false);
  });

  it('fences an in-place CLI restart even when the backend object stays the same', async () => {
    const state: Record<string, any> = {
      lastInitConfig: null,
      backend: {}, cliAdapter: {}, cliLifetimeNonce: 1, codexCliEffortOperation: {},
      cancelCodexCliEffort: async () => { state.cliLifetimeNonce++; },
    };
    const keys = evaluate<(keys: string[], final: boolean) => Promise<boolean>>('handleTuiKeys', state);
    expect(await keys(['Enter'], true)).toBe(false);
  });

  it.each([false, true])('holds queued messages until the picker is visibly closed (observe=%s)', observe => {
    let screen = 'Advanced Reasoning\n› 1. Max\n  2. Ultra\nenter default · s session · esc back';
    const backend = { captureCurrentScreen: () => screen, captureViewport: () => screen };
    const state = {
      backend, cliLifetimeNonce: 1, codexCliEffortRecovery: { backend, lifetime: 1 },
      isObserveBackend: () => observe, renderer: { rawSnapshot: () => screen },
      hasEmptyCodexComposer, parseCodexEffortMenu, stripAnsiScreenText,
      captureBackendScreen: () => screen,
    };
    const held = evaluate<() => boolean>('codexCliEffortNeedsRecovery', state);
    expect(held()).toBe(true);
    screen = '';
    expect(held()).toBe(true);
    screen = '› Ask Codex to do anything';
    expect(held()).toBe(false);
    expect(state.codexCliEffortRecovery).toBeUndefined();
  });

  it('releases queued input after the colored tmux viewport closes the Ultra picker and drops stale holds', () => {
    const esc = String.fromCharCode(27);
    const viewport = esc + '[1m»' + esc + '[22m ' + esc + '[2mAsk Codex to do anything' + esc + '[0m';
    const backend = {
      captureViewport: () => viewport,
      captureCurrentScreen: () => 'Advanced Reasoning\n› 1. Ultra\nenter apply · s session · esc back',
    };
    const state = {
      backend, cliLifetimeNonce: 1, codexCliEffortRecovery: { backend, lifetime: 1 },
      isObserveBackend: () => true, captureBackendScreen: () => backend.captureViewport(),
      hasEmptyCodexComposer, parseCodexEffortMenu, stripAnsiScreenText,
    };
    expect(evaluate<() => boolean>('codexCliEffortNeedsRecovery', state)()).toBe(false);
    expect(state.codexCliEffortRecovery).toBeUndefined();

    const replaced = { backend: {}, cliLifetimeNonce: 2, codexCliEffortRecovery: { backend: {}, lifetime: 1 } };
    expect(evaluate<() => boolean>('codexCliEffortNeedsRecovery', replaced)()).toBe(false);
    expect(replaced.codexCliEffortRecovery).toBeUndefined();
  });
});

describe('app-runner terminal disposition per process kind', () => {
  type Kind = 'feishu daemon' | 'bare core-only' | 'native gateway core';
  function enter(kind: Kind): void {
    vi.stubEnv('BOTMUX_CORE_ONLY', kind === 'feishu daemon' ? '' : '1');
    vi.stubEnv('BOTMUX_NATIVE_GATEWAY_CORE', kind === 'native gateway core' ? '1' : '');
  }

  async function terminalFor(cliId: string, payload: Record<string, unknown>) {
    const send = vi.fn();
    const emitTurnTerminal = vi.fn();
    const final = loadWorkerFunction<(kind: string, payload: Record<string, unknown>) => Promise<boolean>>('handleTrustedCodexAppMarker', {
      lastInitConfig: { cliId }, isCodexAppCliId, normalizeFinalUsage, resolveCodexAppFinalTurnIdentity, bridgePostText,
      runnerFinalOutcome, appRunnerSilenceDisposition, isNativeGatewayCoreProcess,
      currentBotmuxTurnId: 'om_current', currentBotmuxDispatchAttempt: 2,
      send, emitTurnTerminal, log: vi.fn(), cliName: () => cliId, inflightInputs: new InflightInputTracker(),
    });
    await final('final', { ...payload, turnId: 'om_current' });
    expect(emitTurnTerminal).toHaveBeenCalledTimes(1);
    const [turnId, status, , , disposition] = emitTurnTerminal.mock.calls[0];
    return { turnId, status, disposition };
  }

  const RUNNERS = ['minimax', 'dsh'];
  const SENTINELS = [BRIDGE_NOTHING_TO_SEND_SENTINEL, BRIDGE_NO_REPLY_SENTINEL_LEGACY];

  it.each(RUNNERS)('%s: a bare sentinel final is positive silence only in a native gateway core', async (cli) => {
    for (const kind of ['feishu daemon', 'bare core-only', 'native gateway core'] as const) {
      enter(kind);
      for (const content of SENTINELS) {
        const t = await terminalFor(cli, { content });
        expect({ kind, content, status: t.status, disposition: t.disposition }).toEqual({
          kind, content, status: 'completed', disposition: kind === 'native gateway core' ? 'nothing_to_send' : undefined,
        });
      }
    }
  });

  it.each(RUNNERS)('%s: no other final is silence, in any process', async (cli) => {
    for (const kind of ['feishu daemon', 'bare core-only', 'native gateway core'] as const) {
      enter(kind);
      for (const content of ['', ' \n ', `answer\n\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}`, 'answer']) {
        expect((await terminalFor(cli, { content })).disposition, `${kind} ${JSON.stringify(content)}`).toBeUndefined();
      }
    }
  });

  it('a failed or cancelled sentinel final is not silence, even in a native gateway core', async () => {
    enter('native gateway core');
    for (const errorCode of ['cancelled', 'execution_failed']) {
      const t = await terminalFor('minimax', { content: BRIDGE_NOTHING_TO_SEND_SENTINEL, errorCode });
      expect(t.status).not.toBe('completed');
      expect(t.disposition).toBeUndefined();
    }
  });
});

describe('Cursor CoT wiring', () => {
  it('marks the reader chat only after start succeeds and avoids duplicate readers', () => {
    const startResults = [false, true];
    const scope: Record<string, unknown> = {
      cursorCotReaderChatId: undefined,
      startCursorCot: vi.fn(() => startResults.shift() ?? false),
      log: vi.fn(),
    };
    const ensure = loadWorkerFunction<(chatId: string) => void>('ensureCursorCotReader', scope);
    ensure('chat-1');
    expect(scope.cursorCotReaderChatId).toBeUndefined();
    ensure('chat-1');
    expect(scope.cursorCotReaderChatId).toBe('chat-1');
    ensure('chat-1');
    expect(scope.startCursorCot).toHaveBeenCalledTimes(2);
  });

  it('arms Cursor CoT from observed session id, live pid fallback, and skips other CLIs', () => {
    const run = (overrides: Record<string, unknown>) => {
      const scope: Record<string, unknown> = {
        lastInitConfig: { cliId: 'cursor' },
        lastSpawnEffectiveCliSessionId: undefined,
        backend: null,
        findLaunchedCliPid: vi.fn(() => undefined),
        findCursorChatIdByPid: vi.fn(() => undefined),
        ensureCursorCotReader: vi.fn(),
        ...overrides,
      };
      loadWorkerFunction<() => void>('armCursorCotForTurn', scope)();
      return scope;
    };

    const observed = run({ lastSpawnEffectiveCliSessionId: 'chat-observed' });
    expect(observed.ensureCursorCotReader).toHaveBeenCalledWith('chat-observed');
    expect(observed.findCursorChatIdByPid).not.toHaveBeenCalled();

    const byPid = run({
      backend: { cliPid: 100 },
      findLaunchedCliPid: vi.fn(() => 200),
      findCursorChatIdByPid: vi.fn((pid: number) => (pid === 200 ? 'chat-from-pid' : undefined)),
    });
    expect(byPid.findLaunchedCliPid).toHaveBeenCalledWith(100, 'cursor');
    expect(byPid.ensureCursorCotReader).toHaveBeenCalledWith('chat-from-pid');

    const otherCli = run({ lastInitConfig: { cliId: 'codex' }, lastSpawnEffectiveCliSessionId: 'chat-x' });
    expect(otherCli.ensureCursorCotReader).not.toHaveBeenCalled();

    const chatId = 'beee2392-461e-4fc1-b0ae-8a58c4f517fb';
    const fromPath = run({
      codexBridgeRolloutPath: `/home/u/.cursor/projects/slug/agent-transcripts/${chatId}/${chatId}.jsonl`,
      cursorChatIdFromTranscriptPath: (transcript: string) => transcript.match(/agent-transcripts\/([0-9a-f-]{36})\//)?.[1],
    });
    expect(fromPath.ensureCursorCotReader).toHaveBeenCalledWith(chatId);

    const fromMarker = run({
      cursorChatFromSessionMarker: () => ({ chatId: 'chat-marker', path: '/tmp/chat.jsonl' }),
    });
    expect(fromMarker.ensureCursorCotReader).toHaveBeenCalledWith('chat-marker');
  });

  it('uses only the current spawn credential in the real per-turn marker arm', () => {
    const sessionId = '0abd9031-96ef-4cda-8095-1ea4e27df20e';
    const marker = '<botmux_routing>botmux_input_id: 00000000000000000000000000000001</botmux_routing>';
    const findCursorChatBySessionMarker = vi.fn(() => ({ chatId: 'chat-current', path: '/tmp/current.jsonl' }));
    const scope: Record<string, unknown> = {
      lastInitConfig: { cliId: 'cursor', workingDir: '/work/cursor' },
      sessionId,
      cliSpawnGeneration: 2,
      cursorSpawnDiscovery: { generation: 2, sessionId, marker },
      lastSpawnEffectiveCliSessionId: undefined,
      codexBridgeRolloutPath: undefined,
      backend: null,
      findLaunchedCliPid: vi.fn(() => undefined),
      findCursorChatIdByPid: vi.fn(() => undefined),
      currentCursorObservedPid: () => 100,
      processOpenFilesDenial: () => ({ code: 'EACCES', stage: 'readlink' }),
      findCursorChatBySessionMarker,
      ensureCursorCotReader: vi.fn(),
      cursorFdDenialLogged: false,
      cursorMarkerMissLogged: false,
      log: vi.fn(),
    };
    scope.cursorChatFromSessionMarker = loadWorkerFunction('cursorChatFromSessionMarker', scope);
    const arm = loadWorkerFunction<() => void>('armCursorCotForTurn', scope);
    arm();
    expect(findCursorChatBySessionMarker).toHaveBeenCalledExactlyOnceWith(
      sessionId, '/work/cursor', undefined, { spawnMarker: marker },
    );
    expect(scope.ensureCursorCotReader).toHaveBeenCalledExactlyOnceWith('chat-current');

    scope.cursorSpawnDiscovery = { generation: 1, sessionId, marker };
    findCursorChatBySessionMarker.mockClear();
    (scope.ensureCursorCotReader as ReturnType<typeof vi.fn>).mockClear();
    arm();
    expect(findCursorChatBySessionMarker).not.toHaveBeenCalled();
    expect(scope.ensureCursorCotReader).not.toHaveBeenCalled();
  });

  it('starts the Cursor CoT reader in codexBridgeAttach as soon as the path names the chat', () => {
    const chatId = 'beee2392-461e-4fc1-b0ae-8a58c4f517fb';
    const transcriptPath = `/home/u/.cursor/projects/slug/agent-transcripts/${chatId}/${chatId}.jsonl`;
    const attachWithCli = (cliId: string) => {
      const ensureCursorCotReader = vi.fn();
      const scope: Record<string, unknown> = {
        nativeSessionForkPending: () => false,
        structuredBridgeIs: (id: string) => id === cliId,
        // Real path parser: the hunk must derive the chatId from the wire path.
        cursorChatIdFromTranscriptPath,
        ensureCursorCotReader,
        log: vi.fn(),
        fsWatch: () => ({ close: vi.fn() }),
        codexServiceTierTracker: { bind: vi.fn(), observe: vi.fn() },
        codexSubagentLimitTracker: { clear: vi.fn() },
        codexBridgeStartTimer: vi.fn(),
        checkpointStructuredBridgeRecovery: vi.fn(),
      };
      const attach = loadWorkerFunction<(path: string, mode: string) => void>('codexBridgeAttach', scope);
      attach(transcriptPath, 'fresh-empty');
      return { ensureCursorCotReader };
    };

    const cursor = attachWithCli('cursor');
    expect(cursor.ensureCursorCotReader).toHaveBeenCalledExactlyOnceWith(chatId);

    const otherCli = attachWithCli('codex');
    expect(otherCli.ensureCursorCotReader).not.toHaveBeenCalled();
  });

  it('stops the previous Cursor reader and fences its late entries after a chat switch', () => {
    // R2 finding 3: attach(A) -> attach(B) must retire reader A; A's late CoT
    // entries must not be attributed to B's current turn.
    const callbacks = new Map<string, (entries: unknown[]) => void>();
    const observeCotEntries = vi.fn();
    const stopCursorCot = vi.fn();
    const scope: Record<string, unknown> = {
      cursorCotReaderChatId: undefined,
      startCursorCot: vi.fn((chatId: string, cb: (entries: unknown[]) => void) => {
        callbacks.set(chatId, cb);
        return true;
      }),
      stopCursorCot,
      observeCotEntries,
      currentBotmuxTurnId: 'turn-new',
      currentBotmuxDispatchAttempt: 7,
      log: vi.fn(),
    };
    const ensure = loadWorkerFunction<(chatId: string) => void>('ensureCursorCotReader', scope);

    ensure('chat-A');
    expect(scope.cursorCotReaderChatId).toBe('chat-A');
    ensure('chat-B');
    expect(scope.cursorCotReaderChatId).toBe('chat-B');
    expect(stopCursorCot).toHaveBeenCalledExactlyOnceWith('chat-A');

    callbacks.get('chat-A')?.([{ kind: 'thinking', text: 'late A' }]);
    expect(observeCotEntries).not.toHaveBeenCalled();

    callbacks.get('chat-B')?.([{ kind: 'thinking', text: 'live B' }]);
    expect(observeCotEntries).toHaveBeenCalledExactlyOnceWith(
      [{ kind: 'thinking', text: 'live B' }],
      { turnId: 'turn-new', dispatchAttempt: 7 },
    );
  });

  it('fences the first reader incarnation after an A→B→A switch', () => {
    const callbacks: Array<(entries: unknown[]) => void> = [];
    const observeCotEntries = vi.fn();
    const scope: Record<string, unknown> = {
      cursorCotReaderChatId: undefined,
      startCursorCot: vi.fn((_chatId: string, cb: (entries: unknown[]) => void) => {
        callbacks.push(cb);
        return true;
      }),
      stopCursorCot: vi.fn(),
      observeCotEntries,
      currentBotmuxTurnId: 'turn-current',
      currentBotmuxDispatchAttempt: 1,
      log: vi.fn(),
    };
    const ensure = loadWorkerFunction<(chatId: string) => void>('ensureCursorCotReader', scope);
    ensure('chat-A');
    const staleA = callbacks[0]!;
    ensure('chat-B');
    ensure('chat-A');

    staleA([{ kind: 'thinking', text: 'stale first A' }]);
    expect(observeCotEntries).not.toHaveBeenCalled();
    callbacks[2]!([{ kind: 'thinking', text: 'current second A' }]);
    expect(observeCotEntries).toHaveBeenCalledOnce();
  });

  it.each(['false', 'throw'] as const)('retires the old reader when attach switches chat and the new startup returns %s', (failure) => {
    const chatA = 'aaaaaaaa-1111-4222-8333-444455556666';
    const chatB = 'bbbbbbbb-2222-4333-8444-555566667777';
    const callbacks = new Map<string, (entries: unknown[]) => void>();
    const observeCotEntries = vi.fn();
    const stopCursorCot = vi.fn();
    const codexBridgeStartTimer = vi.fn();
    const scope: Record<string, unknown> = {
      nativeSessionForkPending: () => false,
      structuredBridgeIs: (id: string) => id === 'cursor',
      cursorChatIdFromTranscriptPath,
      cursorCotReaderChatId: undefined,
      startCursorCot: vi.fn((chatId: string, cb: (entries: unknown[]) => void) => {
        if (chatId === chatB) {
          if (failure === 'throw') throw new Error('store not ready');
          return false;
        }
        callbacks.set(chatId, cb);
        return true;
      }),
      stopCursorCot,
      observeCotEntries,
      currentBotmuxTurnId: 'turn-B',
      currentBotmuxDispatchAttempt: 7,
      log: vi.fn(),
      fsWatch: () => ({ close: vi.fn() }),
      codexServiceTierTracker: { bind: vi.fn(), observe: vi.fn() },
      codexSubagentLimitTracker: { clear: vi.fn() },
      codexBridgeStartTimer,
      checkpointStructuredBridgeRecovery: vi.fn(),
    };
    scope.ensureCursorCotReader = loadWorkerFunction('ensureCursorCotReader', scope);
    const attach = loadWorkerFunction<(path: string, mode: string) => void>('codexBridgeAttach', scope);
    const pathFor = (id: string) => `/home/u/.cursor/projects/slug/agent-transcripts/${id}/${id}.jsonl`;

    attach(pathFor(chatA), 'fresh-empty');
    attach(pathFor(chatB), 'fresh-empty');
    expect(stopCursorCot).toHaveBeenCalledExactlyOnceWith(chatA);
    expect(scope.cursorCotReaderChatId).toBeUndefined();
    expect(scope.cursorCotAuthorizedChatId).toBe(chatB);
    expect(codexBridgeStartTimer).toHaveBeenCalledTimes(2);

    callbacks.get(chatA)?.([{ kind: 'thinking', text: 'late A' }]);
    expect(observeCotEntries).not.toHaveBeenCalled();
  });

  it('prefers the bridge-bound transcript chat over a stale spawn-time session id', () => {
    // R2 finding 3 precedence: after the bridge binds path B, a stale
    // lastSpawnEffectiveCliSessionId=A must not re-arm reader A.
    const chatId = 'beee2392-461e-4fc1-b0ae-8a58c4f517fb';
    const scope: Record<string, unknown> = {
      lastInitConfig: { cliId: 'cursor' },
      lastSpawnEffectiveCliSessionId: 'stale-spawn-chat-A',
      backend: null,
      findLaunchedCliPid: vi.fn(() => undefined),
      findCursorChatIdByPid: vi.fn(() => undefined),
      ensureCursorCotReader: vi.fn(),
      codexBridgeRolloutPath: `/home/u/.cursor/projects/slug/agent-transcripts/${chatId}/${chatId}.jsonl`,
      cursorChatIdFromTranscriptPath: (transcript: string) => transcript.match(/agent-transcripts\/([0-9a-f-]{36})\//)?.[1],
    };
    loadWorkerFunction<() => void>('armCursorCotForTurn', scope)();
    expect(scope.ensureCursorCotReader).toHaveBeenCalledExactlyOnceWith(chatId);
    expect(scope.findCursorChatIdByPid).not.toHaveBeenCalled();
  });

  it('continues codexBridgeAttach initialization when the Cursor CoT arm throws', () => {
    // R2 finding 4 (attach side): the CoT arm sits before baseline/watcher/timer
    // setup; a throw from the reader arm must be contained and attach must finish.
    const chatId = 'beee2392-461e-4fc1-b0ae-8a58c4f517fb';
    const transcriptPath = `/home/u/.cursor/projects/slug/agent-transcripts/${chatId}/${chatId}.jsonl`;
    const codexBridgeStartTimer = vi.fn();
    const scope: Record<string, unknown> = {
      nativeSessionForkPending: () => false,
      structuredBridgeIs: (id: string) => id === 'cursor',
      cursorChatIdFromTranscriptPath,
      ensureCursorCotReader: () => { throw new Error('cot arm boom'); },
      log: vi.fn(),
      fsWatch: () => ({ close: vi.fn() }),
      codexServiceTierTracker: { bind: vi.fn(), observe: vi.fn() },
      codexSubagentLimitTracker: { clear: vi.fn() },
      codexBridgeStartTimer,
      checkpointStructuredBridgeRecovery: vi.fn(),
    };
    const attach = loadWorkerFunction<(path: string, mode: string) => void>('codexBridgeAttach', scope);
    expect(() => attach(transcriptPath, 'fresh-empty')).not.toThrow();
    expect(codexBridgeStartTimer).toHaveBeenCalledOnce();
  });
});

describe('worker CoT intake with malformed entries', () => {
  function cotWorker(lastInitConfig: Record<string, unknown> = {}) {
    const scope: Record<string, any> = {
      lastInitConfig,
      THINKING_ACCUMULATED_CAP: 60_000,
      thinkingTurnKey: undefined,
      thinkingTurn: undefined,
      thinkingEntries: [],
      thinkingTotalChars: 0,
      thinkingCapNoted: false,
      scheduleThinkingEmit: vi.fn(),
      flushThinkingUpdate: vi.fn(),
      send: vi.fn(),
      log: vi.fn(),
      stripTrailingBridgeSentinelLine,
    };
    for (const name of ['cotEntryChars', 'cotEntryWithoutSentinel', 'observeCotEntries']) scope[name] = loadWorkerFunction(name, scope);
    return scope;
  }

  const tail: CotEntry[] = [
    { kind: 'tool_call', id: 'e1', name: 'Edit', args: '{}', subject: '/work/app/src/feature.ts' },
    { kind: 'tool_call', id: 'b1', name: 'Bash', args: '{}', subject: 'git push origin feat/x' },
    { kind: 'text', text: '已推送。\nBOTMUX_NOTHING_TO_SEND' },
  ];

  it('skips malformed entries across all entry kinds in both ordinary and adopted modes', () => {
    const ordinary = cotWorker();
    expect(() => ordinary.observeCotEntries([{ kind: 'text', text: undefined } as any, ...tail], { turnId: 'om_bad' })).not.toThrow();
    expect(ordinary.thinkingEntries.map((entry: CotEntry) => entry.kind)).toEqual(['tool_call', 'tool_call', 'text']);

    const adopted = cotWorker({ adoptMode: true });
    expect(() => adopted.observeCotEntries([{ kind: 'text', text: undefined } as any, ...tail], { turnId: 'om_bad' })).not.toThrow();
    expect(adopted.thinkingEntries).toEqual(tail);

    const malformed: Record<string, unknown> = {
      'thinking without text': { kind: 'thinking' },
      'tool_call without name': { kind: 'tool_call', id: 't1', args: '{}' },
      'tool_call without args': { kind: 'tool_call', id: 't1', name: 'Bash' },
      'tool_call with a non-string subject': { kind: 'tool_call', id: 't1', name: 'Bash', args: '{}', subject: 42 },
      'tool_result without result': { kind: 'tool_result', id: 't1' },
      'tool_call with a non-string id': { kind: 'tool_call', id: 7, name: 'Bash', args: '{}' },
      'tool_result without id': { kind: 'tool_result', result: 'ok' },
      'unknown kind': { kind: 'image', url: 'x' },
      'null entry': null,
    };
    for (const adoptMode of [false, true]) {
      for (const [label, entry] of Object.entries(malformed)) {
        const w = cotWorker({ adoptMode });
        expect(() => w.observeCotEntries([entry as any, ...tail], { turnId: 'om_bad' }), `${label} adopt=${adoptMode}`).not.toThrow();
        expect(w.thinkingEntries.map((e: CotEntry) => e.kind), label).toEqual(['tool_call', 'tool_call', 'text']);
        expect(Number.isFinite(w.thinkingTotalChars), label).toBe(true);
      }
    }
  });

  it.each([undefined, 'detailed'] as const)('reports the last valid TraeX activity independently of presentation (%s)', codexAppProgress => {
    const config = { cliId: 'traex', codexAppProgress };
    const w1 = cotWorker(config);
    expect(() => w1.observeCotEntries([...tail.slice(0, 2), null as any], { turnId: 'om_bad' })).not.toThrow();
    expect(w1.send).toHaveBeenCalledExactlyOnceWith({
      type: 'turn_progress', turnId: 'om_bad', stage: 'tool_started',
      toolActivity: 'command',
      tools: [
        { id: 'e1', state: 'started', activity: 'edit', detail: 'feature.ts' },
        { id: 'b1', state: 'started', activity: 'command', detail: 'git' },
      ],
    });
    expect(w1.thinkingEntries).toEqual(codexAppProgress === 'detailed' ? tail.slice(0, 2) : [
      { kind: 'tool_call', id: 'e1', name: 'apply_patch', args: '', subject: 'feature.ts', compact: true },
    ]);

    const w2 = cotWorker(config);
    expect(() => w2.observeCotEntries([null as any, { kind: 'text' } as any], { turnId: 'om_bad' })).not.toThrow();
    expect(w2.send).not.toHaveBeenCalled();
    expect(w2.thinkingEntries).toEqual([]);
  });
});

describe('Antigravity worker accounts & usage recovery delivery', () => {
  function token(email: string): string {
    return JSON.stringify({
      id_token_email: email,
      token: { access_token: `access-${email}`, refresh_token: `refresh-${email}`, expiry: '2027-01-01T00:00:00Z' },
    });
  }
  function writeToken(path: string, email: string): void {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, token(email), { mode: 0o600 });
  }

  it('always creates and masks a missing account-vault mount target', () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-agy-mask-test-'));
    tempDirs.push(root);
    const prepare = loadWorkerFunction<(
      root: string,
      hideDirectories: Set<string>,
      hideFiles: Set<string>,
    ) => void>('prepareAntigravityAccountsCredentialMask', {
      join, lstatSync, mkdirSync, realpathSync,
    });
    const hideDirectories = new Set<string>();
    const hideFiles = new Set<string>();
    prepare(root, hideDirectories, hideFiles);

    const vault = join(root, 'antigravity-accounts');
    expect(lstatSync(vault).isDirectory()).toBe(true);
    expect(hideDirectories.has(realpathSync(vault))).toBe(true);
    expect(hideFiles.size).toBe(0);

    rmSync(vault, { recursive: true });
    const target = join(root, 'target');
    writeFileSync(target, 'not a vault');
    symlinkSync(target, vault);
    prepare(root, hideDirectories, hideFiles);
    expect(hideFiles.has(vault)).toBe(true);
  });

  it('aborts managed preflight on reconcile errors and turns post-spawn token rewrites into unknown', () => {
    const reconcileFail = loadWorkerFunction<(opts: AntigravityAccountStoreOptions) => unknown>(
      'reconcileAntigravitySpawnAccount',
      { reconcileActiveAntigravityToken: () => ({ managed: true, error: 'no_enabled_account' }) },
    );
    expect(() => reconcileFail({})).toThrow(/no_enabled_account/);

    const unmanaged = loadWorkerFunction<(opts: AntigravityAccountStoreOptions) => unknown>(
      'reconcileAntigravitySpawnAccount',
      { reconcileActiveAntigravityToken: () => ({ managed: false }) },
    );
    expect(unmanaged({})).toBeUndefined();

    const healthy = loadWorkerFunction<(opts: AntigravityAccountStoreOptions) => { accountId: string } | undefined>(
      'reconcileAntigravitySpawnAccount',
      { reconcileActiveAntigravityToken: () => ({ managed: true, activeId: 'acc2' }) },
    );
    expect(healthy({})?.accountId).toBe('acc2');

    const root = mkdtempSync(join(tmpdir(), 'botmux-agy-confirm-test-'));
    tempDirs.push(root);
    const homeDir = join(root, 'home');
    const botmuxConfigDir = join(root, 'botmux');
    const liveTokenPath = join(homeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    const opts: AntigravityAccountStoreOptions = {
      homeDir, botmuxConfigDir, liveTokenPath,
      now: () => Date.parse('2026-11-20T12:00:00Z'), platform: 'linux', env: {},
    };
    writeToken(liveTokenPath, 'a@example.test');
    saveAntigravityAccount('acc1', opts);
    const second = join(root, 'second.json');
    writeToken(second, 'b@example.test');
    saveAntigravityAccount('acc2', { ...opts, sourceTokenPath: second });
    useAntigravityAccount('acc2', opts);
    const confirm = loadWorkerFunction<(opts: AntigravityAccountStoreOptions, expected: string) => string | null>(
      'confirmAntigravitySpawnAccount', { inspectAntigravityAccounts },
    );
    expect(confirm(opts, 'acc2')).toBe('acc2');
    writeToken(liveTokenPath, 'a@example.test');
    expect(confirm(opts, 'acc2')).toBeNull();
  });

  it('sends a recovery edge after a degraded idle frame, then deduplicates it', async () => {
    vi.useFakeTimers();
    const nativeError = '⚠ Individual quota reached. Resets in 124h24m15s.\nError ID: old\n────\n>\n────\n';
    const recovered = nativeError + '? for shortcuts';
    let captures = 0;
    const captureBackendScreen = () => {
      captures += 1;
      if (captures === 1) return nativeError;
      if (captures === 2) throw new Error('transient native capture failure');
      return recovered;
    };
    const usageLimitTracker = createUsageLimitTracker({ isRateKindSuppressed: () => false, isOutputActive: () => false });
    const classify = loadWorkerFunction<(content: string, status: 'idle') => any>('classifyUsageLimitWithNativeEvidence', {
      cliAdapter: { id: 'antigravity' }, backend: {}, captureBackendScreen,
      backendScreenEvidenceIsAuthoritativeForMutation: () => true,
      stripAnsiScreenText, isAntigravityWorkingScreen, isAntigravityReadyComposerScreen,
      usageLimitTracker, reconcileUsageLimitState, rememberAntigravityQuota, antigravityQuotaHistory: undefined,
      unconfirmedAntigravityQuotas: new Map(), ANTIGRAVITY_QUOTA_HISTORY_LIMIT,
    });
    let snapshotReads = 0;
    class FakeRenderer {
      snapshot() { snapshotReads += 1; return { content: 'display without quota text', changed: snapshotReads <= 2 }; }
      rawSnapshot() { return recovered; }
      dispose() {}
    }
    class FakePromptSuggestions { observe() {} take() { return undefined; } }
    const messages: Array<Record<string, unknown>> = [];
    const startScreenUpdates = loadWorkerFunction<() => void>('startScreenUpdates', {
      TerminalRenderer: FakeRenderer, PromptSuggestionPublisher: FakePromptSuggestions,
      renderCols: 80, renderRows: 24, screenUpdateTimer: undefined, SCREEN_UPDATE_INTERVAL_MS: 100,
      backend: {}, cliSpawnGeneration: 1, awaitingFirstPrompt: false, observedPaneGridRevision: 0,
      lastPtyActivityAtMs: 0, shouldCaptureScreen: () => true, isScreenSelfDriven: () => false,
      snapshotToText: async () => null, snapshotWithLatestRuntimeStatus, projectedRuntimeScreenStatus: () => 'idle',
      classifyUsageLimitWithNativeEvidence: classify, cliAdapter: { id: 'antigravity' },
      lastInitConfig: { cliId: 'antigravity' }, lastAnalyzerSnapshot: '',
      traexQuestionBridgeActive: () => false, traexQuestionFlowVisible: () => false,
      observeTraexAutoModelCapacity: () => {}, publishNativeReasoningFooter: () => {},
      promptSuggestionReportTurn: () => undefined, settleBackgroundTasksFromSiblings: () => {},
      refreshBackgroundWait: () => {}, backgroundWaitTasks: 0, startupInputHeld: () => false,
      backgroundWaitPayload: () => ({}), modelRequestPayload: () => ({}), modelRequestClock: new ClaudeModelRequestClock(),
      currentBotmuxTurnId: undefined, currentBotmuxDispatchAttempt: undefined,
      send: (message: Record<string, unknown>) => messages.push(message), log: () => {},
    });

    startScreenUpdates();
    await vi.advanceTimersByTimeAsync(100);
    expect(messages).toEqual([expect.objectContaining({ status: 'limited' })]);
    await vi.advanceTimersByTimeAsync(100);
    expect(messages).toHaveLength(2);
    expect(messages[1]).toMatchObject({ status: 'idle' });
    expect(messages[1]?.usageLimitRecovery).toBeUndefined();

    await vi.advanceTimersByTimeAsync(100);
    expect(messages).toHaveLength(3);
    expect(messages[2]).toMatchObject({ status: 'idle', usageLimitRecovery: 'antigravity-ready-composer' });

    await vi.advanceTimersByTimeAsync(400);
    expect(messages).toHaveLength(3);
  });
});

describe('Claude classifier billing blocking notice', () => {
  const screen = readFileSync(join(__dirname, 'fixtures/stuck-pages/claude-auto-mode-billing.snap'), 'utf8');

  it('classifies only Claude family with full heading/footer semantics and offers no approval keys', () => {
    const family = createClaudeCodeAdapter().stuckPageFamily;
    expect(family).toBe('claude');
    expect(classifyStuckPage(screen, family)).toBe('claude auto mode billing');
    expect(shouldHoldInputForStuckPage(screen, family)).toBe(true);
    for (const other of ['codex-family', 'kimi', 'antigravity'] as const) {
      expect(classifyStuckPage(screen, other)).toBeUndefined();
    }
    for (const bad of [
      screen + '\nModel is working',
      screen.replace("We're changing auto mode", 'Quoted old notice'),
      screen.replace('its classifier requests are billed as before', 'ordinary requests'),
      screen.replace('Enter to continue · Esc to cancel', 'Continue? [Y/n]'),
    ]) {
      expect(classifyStuckPage(bad, 'claude')).toBeUndefined();
    }
    expect(classifyStuckPage(screen + '\n'.repeat(70), 'claude')).toBe('claude auto mode billing');
    for (const key of ['Enter', 'Escape', 't', 'y']) {
      expect(isAllowedStuckKeySequence('claude auto mode billing', [key])).toBe(false);
    }
  });

  it('arms once in a restored worker and raises a stalled notice once per window', () => {
    const arm = vi.fn();
    const scope = {
      hookReviewInputHold: false, hookReviewInputHoldRevision: 0,
      cliAdapter: { stuckPageFamily: 'claude' },
      hookReviewHoldBlocks: (snapshot: string) => classifyStuckPage(snapshot, 'claude') !== undefined,
      traexQuestionBridgeActive: () => false, log: () => {},
      stuckDetector: { arm },
    };
    const refresh = loadWorkerFunction<(snapshot: string) => void>('refreshHookReviewInputHold', scope);
    refresh(screen);
    refresh(screen);
    expect(scope.hookReviewInputHold).toBe(true);
    expect(arm).toHaveBeenCalledTimes(1);

    vi.useFakeTimers();
    const onStuck = vi.fn();
    const detector = new StuckDetector(1000, {
      isActuallyStuck: () => true,
      onStuck,
      getSnapshot: () => screen,
      matchSnapshot: snapshot => classifyStuckPage(snapshot, 'claude'),
    });
    try {
      detector.arm();
      vi.advanceTimersByTime(5000);
      expect(onStuck).toHaveBeenCalledTimes(1);
      expect(onStuck.mock.calls[0][1]).toBe('claude auto mode billing');
      detector.arm();
      vi.advanceTimersByTime(1000);
      expect(onStuck).toHaveBeenCalledTimes(2);
    } finally {
      detector.dispose();
    }
  });
});

describe('runtimeIdentityForContract for a re-attached Antigravity CLI', () => {
  const LIVE = 'eeb1eff1-8614-46c5-83a0-512806c17aba';

  function antigravityScope(overrides: Record<string, unknown> = {}) {
    const scope = new WorkerSessionEventScope({ appId: 'a', sessionId: 's' }, { workerId: 'w', generation: 2 });
    const resolveActiveSessionId = vi.fn((_pty: { cliPid?: number; cliCwd?: string }) => LIVE as string | undefined);
    const env: Record<string, unknown> = {
      backend: { cliPid: 1520027, isReattach: true },
      codexRpcEngine: undefined,
      effectiveBackendType: 'tmux',
      lastInitConfig: { cliId: 'antigravity', cliSessionId: LIVE, workingDir: '/work' },
      cliAdapter: { resolveActiveSessionId },
      workerSessionEventScope: scope,
      readProcessStartIdentity: () => '461270632',
      nativeSessionForkPending: () => false,
      lastSpawnEffectiveResume: false,
      lastSpawnEffectiveCliSessionId: undefined,
      ...overrides,
    };
    const readIdentity = loadWorkerFunction<(binding: any) => any>('runtimeIdentityForContract', env);
    return { scope, env, resolveActiveSessionId, readIdentity };
  }

  it('names the live conversation on first binding, handles absent/rotation/fork/fresh/runner states, and keeps proven identity', () => {
    const s = antigravityScope();
    expect(s.readIdentity(s.scope.beginRuntime())).toEqual({
      backend: 'tmux', physicalId: '1520027:461270632', proof: 'process_start', nativeSessionId: LIVE,
    });
    expect(s.resolveActiveSessionId).toHaveBeenCalledWith({ cliPid: 1520027, cliCwd: '/work' });

    const s2 = antigravityScope();
    s2.resolveActiveSessionId.mockReturnValue(undefined);
    expect(s2.readIdentity(s2.scope.beginRuntime())).toEqual({
      backend: 'tmux', physicalId: '1520027:461270632', proof: 'process_start',
    });

    const mismatch = antigravityScope({ lastSpawnEffectiveResume: true, lastSpawnEffectiveCliSessionId: '0b0e2b4a-0000-4000-8000-000000000001' });
    expect(mismatch.readIdentity(mismatch.scope.beginRuntime()).nativeSessionId).toBeUndefined();

    const rotated = antigravityScope({
      lastSpawnEffectiveResume: true,
      lastSpawnEffectiveCliSessionId: '0b0e2b4a-0000-4000-8000-000000000001',
      lastSpawnPersistentReattach: true,
    });
    expect(rotated.readIdentity(rotated.scope.beginRuntime()).nativeSessionId).toBe(LIVE);

    expect(antigravityScope({ nativeSessionForkPending: () => true }).readIdentity(antigravityScope().scope.beginRuntime()).nativeSessionId).toBeUndefined();

    const fresh = antigravityScope({ backend: { cliPid: 1520027, isReattach: false } });
    expect(fresh.readIdentity(fresh.scope.beginRuntime()).nativeSessionId).toBeUndefined();
    expect(fresh.resolveActiveSessionId).not.toHaveBeenCalled();

    const runner = antigravityScope({ cliAdapter: { resolveActiveSessionId: vi.fn(() => LIVE), runnerFramedInput: true } });
    expect(runner.readIdentity(runner.scope.beginRuntime()).nativeSessionId).toBeUndefined();

    const proven = antigravityScope();
    const bound = proven.scope.beginRuntime();
    bound.identity = { backend: 'tmux', physicalId: '1520027:461270632', proof: 'process_start', nativeSessionId: LIVE };
    proven.resolveActiveSessionId.mockReturnValue('0b0e2b4a-0000-4000-8000-000000000002');
    expect(proven.readIdentity(bound).nativeSessionId).toBe(LIVE);
  });
});
