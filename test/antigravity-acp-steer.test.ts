import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  runAntigravityAcp,
  type AntigravityAcpController,
  type AntigravityAcpOptions,
} from '../src/services/antigravity-acp.js';
import { createAntigravityAcpAdapter } from '../src/adapters/cli/antigravity-acp.js';
import { RunnerControlDecoder } from '../src/adapters/cli/runner-control-channel.js';
import { GROUP_CONTEXT_NATIVE_INPUT_PROOF_KINDS } from '../src/services/group-context-delivery-store.js';
import { ActiveTurnAuthority } from '../src/core/active-turn-authority.js';
import { TurnTerminalDeduper } from '../src/services/turn-terminal-deduper.js';
import { resolveCodexAppFinalTurnIdentity } from '../src/adapters/cli/codex-app-turn.js';
import { runnerFinalOutcome } from '../src/services/runner-final-outcome.js';
import { terminalReleasesDurableTurn } from '../src/utils/pending-input-queue.js';
import { turnFailureDiagnostics } from '../src/services/turn-failure-diagnostics.js';
import { isValidMarkerIdentityTurnId } from '../src/core/turn-id-shape.js';
import { spawnTsScript, tsRunnerPrefix } from './helpers/ts-runner.js';
import { workerSubmitHarness } from './helpers/worker-submit-harness.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const roots: string[] = [];
const children: ChildProcessWithoutNullStreams[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const closed = new Promise<void>(resolveClosed => child.once('close', () => resolveClosed()));
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 3_000);
    try { await closed; } finally { clearTimeout(timer); }
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function quote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function createFakeAgy(mode: string) {
  const root = mkdtempSync(join(tmpdir(), 'botmux-agy-steer-'));
  roots.push(root);
  const log = join(root, 'acp.jsonl');
  const executable = join(root, 'agy');
  writeFileSync(
    executable,
    `#!/bin/sh\nexec ${[tsRunnerPrefix().command, resolve('test/fixtures/fake-antigravity-acp.mjs')].map(quote).join(' ')} "$@"\n`,
    { mode: 0o700 },
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: root,
    AGY_TEST_LOG: log,
    AGY_TEST_MODE: mode,
  };
  const calls = () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  return { root, log, executable, env, calls };
}

function frame(payload: Record<string, unknown>): string {
  return `::botmux-antigravity:${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')}\n`;
}

interface ParsedMarker {
  kind: string;
  payload: Record<string, unknown>;
}

function spawnAntigravityRunner(mode: string) {
  const f = createFakeAgy(mode);
  const child = spawnTsScript(
    resolve('src/antigravity-runner.ts'),
    ['--agy-bin', f.executable, '--cwd', f.root],
    { env: f.env },
  ) as ChildProcessWithoutNullStreams;
  children.push(child);

  const decoder = new RunnerControlDecoder();
  const markers: ParsedMarker[] = [];
  let display = '';
  const listeners = new Set<() => void>();
  const notify = () => { for (const fn of listeners) fn(); };

  child.stdout.on('data', chunk => {
    display += decoder.push(chunk.toString(), true, body => {
      const idx = body.indexOf(':');
      const kind = idx >= 0 ? body.slice(0, idx) : body;
      const raw = idx >= 0 ? body.slice(idx + 1) : '';
      let payload: Record<string, unknown> = {};
      if (raw) {
        try { payload = JSON.parse(Buffer.from(raw, 'base64').toString('utf8')); } catch { /* ignore */ }
      }
      markers.push({ kind, payload });
    });
    notify();
  });

  const waitFor = (predicate: () => boolean, label: string, timeoutMs = 10_000): Promise<void> => {
    if (predicate()) return Promise.resolve();
    return new Promise((resolveWait, rejectWait) => {
      const timer = setTimeout(() => {
        listeners.delete(check);
        rejectWait(new Error(`Timed out waiting for ${label}; markers=${JSON.stringify(markers)} display=${JSON.stringify(display)}`));
      }, timeoutMs);
      const check = () => {
        if (!predicate()) return;
        clearTimeout(timer);
        listeners.delete(check);
        resolveWait();
      };
      listeners.add(check);
    });
  };

  return {
    ...f,
    child,
    markers,
    getDisplay: () => display,
    waitFor,
    sendFrame: (payload: Record<string, unknown>) => child.stdin.write(frame(payload)),
    waitReady: () => waitFor(() => display.includes('Antigravity ACP runner ready.\n›\n'), 'runner ready'),
  };
}

describe('Antigravity ACP transport live steering (runAntigravityAcp)', () => {
  it('injects a mid-turn steer via concurrent session/prompt on the same ACP process and discards pre-steer draft', async () => {
    const f = createFakeAgy('steer');
    let controller: AntigravityAcpController | undefined;
    let consumedCount = 0;
    let steerPromise: Promise<boolean> | undefined;
    const options: AntigravityAcpOptions = {
      executable: f.executable,
      cwd: f.root,
      env: f.env,
      content: 'initial task',
      onController: ctrl => { controller = ctrl; },
      onSession: () => {},
      onConsumed: () => { consumedCount += 1; },
      onTool: () => {
        if (!steerPromise) steerPromise = controller!.steer('follow-up B');
      },
    };
    const answer = await runAntigravityAcp(options, new AbortController().signal);
    expect(await steerPromise).toBe(true);
    expect(answer).toBe('steered:follow-up B');
    expect(consumedCount).toBe(1);
    const promptCalls = f.calls().filter(c => c.method === 'session/prompt');
    expect(promptCalls).toHaveLength(2);
    expect(new Set(promptCalls.map(c => c.pid)).size).toBe(1);
    // Once completed, the closed controller rejects late steers cleanly.
    expect(await controller!.steer('too late')).toBe(false);
  });

  it('supports chained multi-steer (P1 -> P2 -> P3) in one active turn', async () => {
    const f = createFakeAgy('steer');
    let controller: AntigravityAcpController | undefined;
    let steered: Promise<[boolean, boolean]> | undefined;
    const answer = await runAntigravityAcp({
      executable: f.executable,
      cwd: f.root,
      env: f.env,
      content: 'task 1',
      onController: ctrl => { controller = ctrl; },
      onSession: () => {},
      onTool: () => {
        if (!steered) {
          steered = Promise.all([controller!.steer('steer B'), controller!.steer('steer C')]);
        }
      },
    }, new AbortController().signal);
    expect(await steered).toEqual([true, true]);
    expect(answer).toBe('steered:steer B -> steer C');
    const promptCalls = f.calls().filter(c => c.method === 'session/prompt');
    expect(promptCalls).toHaveLength(3);
    expect(new Set(promptCalls.map(c => c.pid)).size).toBe(1);
  });

  it('buffers an early steer arriving before session/new completes and flushes it once the initial prompt launches', async () => {
    const f = createFakeAgy('steer-slow-init');
    let steerPromise: Promise<boolean> | undefined;
    const answer = await runAntigravityAcp({
      executable: f.executable,
      cwd: f.root,
      env: f.env,
      content: 'slow init task',
      onController: ctrl => {
        steerPromise = ctrl.steer('early steer');
      },
      onSession: () => {},
    }, new AbortController().signal);
    expect(await steerPromise).toBe(true);
    expect(answer).toBe('steered:early steer');
  });

  it('returns false without failing the active host turn when the peer rejects a concurrent session/prompt', async () => {
    const f = createFakeAgy('steer-reject');
    let controller: AntigravityAcpController | undefined;
    let steerPromise: Promise<boolean> | undefined;
    const answer = await runAntigravityAcp({
      executable: f.executable,
      cwd: f.root,
      env: f.env,
      content: 'host task',
      onController: ctrl => { controller = ctrl; },
      onSession: () => {},
      onTool: () => {
        if (!steerPromise) steerPromise = controller!.steer('rejected follow-up');
      },
    }, new AbortController().signal);
    expect(await steerPromise).toBe(false);
    expect(answer).toBe('done:host task');
  });

  it('cancels an already-steered turn cleanly via AbortSignal and rejects subsequent steers', async () => {
    const f = createFakeAgy('steer-hold');
    const abortController = new AbortController();
    let acpController: AntigravityAcpController | undefined;
    let steerAccepted: Promise<boolean> | undefined;
    const turnPromise = runAntigravityAcp({
      executable: f.executable,
      cwd: f.root,
      env: f.env,
      content: 'long task',
      onController: ctrl => { acpController = ctrl; },
      onSession: () => {},
      onTool: () => {
        if (!steerAccepted) {
          steerAccepted = acpController!.steer('steered hold');
          void steerAccepted.then(ok => {
            expect(ok).toBe(true);
            abortController.abort();
          });
        }
      },
    }, abortController.signal);
    await expect(turnPromise).rejects.toThrow('Antigravity ACP cancelled');
    expect(await steerAccepted).toBe(true);
    expect(await acpController!.steer('after cancel')).toBe(false);
    // `session/cancel` is a best-effort frame written immediately before the
    // teardown reaps the owned process group. The parent can SIGTERM the fake
    // before its readline records the frame; under Bun that scheduling wins
    // deterministically while node/vitest happens to let the frame land first.
    // The guaranteed contract here is the cancelled rejection above and the
    // refusal of later steers; cancel delivery + process reaping is pinned by
    // the cancellation suite in antigravity-acp.test.ts.
  });
});

describe('Antigravity ACP runner framed steering (antigravity-runner.ts)', () => {
  it('emits turn_started, antigravity_acp_consumed, steer_accepted and combined final with steeredTurns', async () => {
    const runner = spawnAntigravityRunner('steer');
    await runner.waitReady();

    runner.sendFrame({ type: 'message', content: 'first task', replyTurnId: 'turn-1', replyDispatchAttempt: 1 });
    await runner.waitFor(() => runner.markers.some(m => m.kind === 'antigravity_acp_consumed'), 'consumed marker');

    runner.sendFrame({ type: 'message', content: 'steer two', replyTurnId: 'turn-2', replyDispatchAttempt: 2 });
    await runner.waitFor(
      () => runner.markers.some(m => m.kind === 'steer_accepted' && m.payload.turnId === 'turn-2'),
      'steer_accepted turn-2',
    );
    runner.sendFrame({ type: 'message', content: 'steer three', replyTurnId: 'turn-3' });

    await runner.waitFor(() => runner.markers.some(m => m.kind === 'final'), 'final marker');
    await runner.waitFor(() => (runner.getDisplay().match(/^›$/gm)?.length ?? 0) === 2, 'single post-turn prompt');

    const started = runner.markers.find(m => m.kind === 'turn_started');
    expect(started?.payload).toMatchObject({
      turnId: 'turn-1',
      dispatchAttempt: 1,
      nativeSessionId: 'native-agy-test-session',
    });

    const consumed = runner.markers.filter(m => m.kind === 'antigravity_acp_consumed');
    expect(consumed).toHaveLength(1);
    expect(consumed[0]!.payload).toMatchObject({
      turnId: 'turn-1',
      dispatchAttempt: 1,
      nativeSessionId: 'native-agy-test-session',
    });

    const steers = runner.markers.filter(m => m.kind === 'steer_accepted');
    expect(steers).toHaveLength(2);
    expect(steers[0]!.payload).toMatchObject({
      turnId: 'turn-2',
      dispatchAttempt: 2,
      hostTurnId: 'turn-1',
      hostDispatchAttempt: 1,
      nativeSessionId: 'native-agy-test-session',
    });
    expect(typeof steers[0]!.payload.acceptedAtMs).toBe('number');
    expect(steers[1]!.payload).toMatchObject({
      turnId: 'turn-3',
      hostTurnId: 'turn-1',
      hostDispatchAttempt: 1,
      nativeSessionId: 'native-agy-test-session',
    });

    const finals = runner.markers.filter(m => m.kind === 'final');
    expect(finals).toHaveLength(1);
    expect(finals[0]!.payload).toMatchObject({
      turnId: 'turn-1',
      dispatchAttempt: 1,
      content: 'steered:steer two -> steer three',
      steeredTurns: [
        { turnId: 'turn-2', dispatchAttempt: 2 },
        { turnId: 'turn-3' },
      ],
    });
  });

  it('falls back to sequential execution without emitting a premature ready prompt when steer is rejected', async () => {
    const runner = spawnAntigravityRunner('steer-reject');
    await runner.waitReady();

    runner.sendFrame({ type: 'message', content: 'host one', replyTurnId: 'turn-a' });
    await runner.waitFor(() => runner.markers.some(m => m.kind === 'antigravity_acp_consumed'), 'consumed turn-a');
    runner.sendFrame({ type: 'message', content: 'queued two', replyTurnId: 'turn-b' });

    await runner.waitFor(() => runner.markers.filter(m => m.kind === 'final').length === 2, 'two sequential finals');
    await runner.waitFor(() => (runner.getDisplay().match(/^›$/gm)?.length ?? 0) === 2, 'idle prompt after queue drain');

    expect(runner.markers.filter(m => m.kind === 'steer_accepted')).toHaveLength(0);
    const finals = runner.markers.filter(m => m.kind === 'final');
    expect(finals[0]!.payload).toMatchObject({ turnId: 'turn-a', content: 'done:host one' });
    expect(finals[0]!.payload.steeredTurns).toBeUndefined();
    expect(finals[1]!.payload).toMatchObject({ turnId: 'turn-b', content: 'done:queued two' });
    expect(runner.markers.filter(m => m.kind === 'turn_started').map(m => m.payload.turnId)).toEqual(['turn-a', 'turn-b']);
  });

  it('queues /compact sequentially instead of steering it mid-turn', async () => {
    const runner = spawnAntigravityRunner('steer');
    await runner.waitReady();

    runner.sendFrame({ type: 'message', content: 'active work', replyTurnId: 'turn-work' });
    await runner.waitFor(() => runner.markers.some(m => m.kind === 'antigravity_acp_consumed'), 'consumed turn-work');
    runner.sendFrame({ type: 'message', content: '/compact', replyTurnId: 'turn-compact' });

    await runner.waitFor(() => runner.markers.filter(m => m.kind === 'final').length === 2, 'two finals with /compact');
    expect(runner.markers.filter(m => m.kind === 'steer_accepted')).toHaveLength(0);
    expect(runner.markers.filter(m => m.kind === 'final').map(m => m.payload.turnId)).toEqual(['turn-work', 'turn-compact']);
  });

  it('preserves already-accepted steeredTurns on cancelled final when interrupted by Ctrl+C', async () => {
    const runner = spawnAntigravityRunner('steer-hold');
    await runner.waitReady();

    runner.sendFrame({ type: 'message', content: 'host work', replyTurnId: 'turn-h' });
    await runner.waitFor(() => runner.markers.some(m => m.kind === 'antigravity_acp_consumed'), 'consumed turn-h');
    runner.sendFrame({ type: 'message', content: 'steered work', replyTurnId: 'turn-s' });
    await runner.waitFor(() => runner.markers.some(m => m.kind === 'steer_accepted'), 'steer_accepted turn-s');

    runner.child.stdin.write('\x03');
    await runner.waitFor(() => runner.markers.some(m => m.kind === 'final'), 'cancelled final');

    const final = runner.markers.find(m => m.kind === 'final');
    expect(final?.payload).toMatchObject({
      turnId: 'turn-h',
      errorCode: 'cancelled',
      steeredTurns: [{ turnId: 'turn-s' }],
    });
  });
});

describe('Antigravity ACP adapter & worker steer state machine', () => {
  it('enables type-ahead, forwards dispatchAttempt/displayText, and registers native ACP proof kinds', async () => {
    const adapter = createAntigravityAcpAdapter('/bin/true');
    expect(adapter.supportsTypeAhead).toBe(true);
    expect(GROUP_CONTEXT_NATIVE_INPUT_PROOF_KINDS).toContain('antigravity_acp_prompt');
    expect(GROUP_CONTEXT_NATIVE_INPUT_PROOF_KINDS).toContain('antigravity_acp_steer');

    const writes: string[] = [];
    const res = await adapter.writeInput(
      { write: data => { writes.push(data); } },
      'hello steer',
      { turnId: 'turn-42', dispatchAttempt: 3, displayText: 'hello' },
    );
    expect(res).toMatchObject({ submitted: true });
    expect(writes).toHaveLength(1);
    const decoded = JSON.parse(Buffer.from(writes[0]!.replace(/^::botmux-antigravity:/, '').trim(), 'base64').toString('utf8'));
    expect(decoded).toMatchObject({
      type: 'message',
      content: 'hello steer',
      replyTurnId: 'turn-42',
      replyDispatchAttempt: 3,
      displayText: 'hello',
    });
  });

  function liveAntigravityAcpTurn() {
    const { scope: s, flush } = workerSubmitHarness();
    Object.assign(s, {
      lastInitConfig: { cliId: 'antigravity' },
      isPromptReady: false,
      currentBotmuxTurnId: 'host',
      currentBotmuxDispatchAttempt: 1,
      codexBridgeFallbackActive: () => false,
      currentTurnHasFinalEvidence: () => false,
      markTurnRetired: vi.fn(),
      stampMojoTurnMark: vi.fn(),
      armAntigravityCotForTurn: vi.fn(),
      isRemoteBackendType: () => false,
      effectiveBackendType: 'tmux',
      resolveAntigravityProofTranscriptPath: () => undefined,
      resolveAntigravityTranscriptPath: () => undefined,
      existsSync: () => false,
      settleSubmission: vi.fn(),
      scheduleFinalTransitionRetry: vi.fn(),
      setCaptureIdentity: (id: string, attempt: number) => {
        s.currentBotmuxTurnId = id;
        s.currentBotmuxDispatchAttempt = attempt;
      },
    });
    s.cliAdapter.id = 'antigravity';
    s.cliAdapter.runnerFramedInput = true;
    s.cliAdapter.supportsTypeAhead = true;
    s.cliAdapter.writeInput.mockResolvedValue({ submitted: true });
    return { s, flush };
  }

  it('writes interactive follow-ups via type-ahead without rotating host capture, and holds durable writes after IM final', async () => {
    const { s, flush } = liveAntigravityAcpTurn();
    await flush();
    expect(s.cliAdapter.writeInput).toHaveBeenCalledOnce();
    expect(s.currentBotmuxTurnId).toBe('host');
    expect(s.queuedTypeAheadTurns).toMatchObject([{ turnId: 'delivery' }]);

    // After mid-turn IM final delivery, a durable write waits for native completion instead of rotating.
    const { s: s2, flush: flush2 } = liveAntigravityAcpTurn();
    s2.currentTurnHasFinalEvidence = () => true;
    await flush2();
    expect(s2.cliAdapter.writeInput).not.toHaveBeenCalled();
    expect(s2.currentBotmuxTurnId).toBe('host');
    expect(s2.pendingMessages).toHaveLength(1);
  });

  it('holds the 17th pending Antigravity ACP turn in the worker until the runner drains, and leaves terminal Antigravity untouched', async () => {
    const { s, flush } = liveAntigravityAcpTurn();
    const head = s.pendingMessages[0];
    s.queuedTypeAheadTurns.push(...Array.from({ length: 16 }, (_, i) => ({ turnId: `queued-${i}` })));
    await flush();
    expect(s.cliAdapter.writeInput).not.toHaveBeenCalled();
    expect(s.pendingMessages).toEqual([head]);

    // Terminal Antigravity (runnerFramedInput = false) must NOT take the ACP steer/hold branch.
    const { s: term, flush: flushTerm } = liveAntigravityAcpTurn();
    term.cliAdapter.runnerFramedInput = false;
    term.currentTurnHasFinalEvidence = () => true;
    await flushTerm();
    expect(term.cliAdapter.writeInput).toHaveBeenCalledOnce();
    expect(term.currentBotmuxTurnId).toBe('delivery');
  });

  it('reconciles turn_started, antigravity_acp_consumed, steer_accepted and absorbed steeredTurns settlement in worker', async () => {
    const sent: any[] = [];
    const scope: Record<string, any> = {
      sessionId: 'sid-agy-acp',
      lastInitConfig: { cliId: 'antigravity' },
      cliAdapter: { runnerFramedInput: true },
      cliName: () => 'Antigravity',
      isCodexAppCliId: () => false,
      resolveCodexAppFinalTurnIdentity,
      runnerFinalOutcome,
      normalizeFinalUsage: () => undefined,
      bridgePostText: (text: string) => text,
      appRunnerSilenceDisposition: () => undefined,
      isNativeGatewayCoreProcess: () => false,
      readSendMarkers: () => [],
      bridgeGateInputForTurn: (_sid: string, identity: { turnId?: string; dispatchAttempt?: number }, opts: Record<string, any>) => ({
        sessionId: 'sid-agy-acp',
        turnId: identity.turnId,
        dispatchAttempt: identity.dispatchAttempt,
        ...opts,
      }),
      notifyExplicitRepliesObserved: vi.fn(),
      attributableExplicitReplyMarkersForTurnWindow: () => [],
      shouldSuppressBridgeEmit: () => false,
      replyDeliveryMode: () => 'send' as const,
      rememberBridgedText: vi.fn(),
      detectUsageLimitText: () => undefined,
      emitUsageLimitFromStructuredSignal: () => false,
      backgroundWaitPayload: () => ({}),
      noteTurnOutputObserved: vi.fn(),
      flushThinkingUpdate: vi.fn(),
      currentBotmuxTurnId: undefined,
      currentBotmuxDispatchAttempt: undefined,
      currentBotmuxCallerOpenId: undefined,
      currentBotmuxLinkRefMode: undefined,
      currentVcMeetingImTurnOrigin: undefined,
      currentTurnSteerPromoted: false,
      currentPromotedAbsorbedTurn: false,
      onlyloopsRunnerState: {},
      queuedTypeAheadTurns: [],
      retiredTurnIds: new Set<string>(),
      activeTurnAuthority: new ActiveTurnAuthority(),
      emittedTurnTerminals: new TurnTerminalDeduper(),
      durableTurnInFlight: false,
      remoteRunnerRecoveredTurnInFlight: false,
      submitFailureChains: new Map(),
      cliSpawnGeneration: 1,
      cancelSubmitFailureChainForTerminal: vi.fn(),
      turnExecutionClock: { settle: () => undefined, peek: () => undefined, forget: vi.fn() },
      codexBridgeQueue: { dropPendingTurn: () => false },
      backgroundTaskTracker: { backgroundWait: () => 0, pending: () => 0, hasPendingNonPersistentMonitor: () => false },
      foldBackgroundUpdatesEnabled: () => false,
      directSubmitBindingTracker: { takeForTerminal: () => undefined },
      captureTurnFailureDiagnostics: false,
      turnFailureScreen: () => undefined,
      turnFailureDiagnostics,
      turnFailedWithoutOutput: () => false,
      recoverDeferredPromptReadyAtTurnTerminal: vi.fn(),
      redriveVisibleTurnInputAtBoundary: vi.fn(),
      terminalReleasesDurableTurn,
      inflightInputs: { onTurnStarted: vi.fn(), retireTurn: vi.fn(), onTurnComplete: vi.fn() },
      startupNativeInputSeen: false,
      lastWrittenCliInput: undefined,
      isUnsentInputReplayable: () => false,
      isValidMarkerIdentityTurnId,
      rememberQueuedTurnAdvanceForPendingReady: vi.fn(),
      writeCliPidMarker: vi.fn(),
      publishSandboxRelayCapability: vi.fn(),
      completeManagedTurnOriginRevocation: vi.fn(),
      sandboxRelayCapability: null,
      crossPrincipalIsolationOn: () => false,
      flushPending: vi.fn(),
      queueMicrotask: (fn: () => void) => queueMicrotask(fn),
      syncQueuedTurnsFromMarkerDisk: () => false,
      currentTurnHasFinalEvidence: () => false,
      cancelAntigravityFoldedReconcilePending: vi.fn(),
      rejectCodexAppControlMarker: vi.fn(),
      send: (msg: any) => sent.push(msg),
      log: vi.fn(),
    };
    scope.markTurnRetired = (turnId?: string) => { if (turnId) scope.retiredTurnIds.add(turnId); };
    scope.setCaptureIdentity = (turnId?: string, dispatchAttempt?: number, caller?: string) => {
      scope.currentBotmuxTurnId = turnId;
      scope.currentBotmuxDispatchAttempt = dispatchAttempt;
      scope.currentBotmuxCallerOpenId = caller;
    };
    for (const name of [
      'turnAuthorityIdentity',
      'adoptActiveTurnWhenIsolationOff',
      'markActiveTurnStarted',
      'releaseActiveTurnAuthority',
      'releaseTerminatedActiveTurnAuthority',
      'retireSkippedQueuedPrefix',
      'dropQueuedTurnRecord',
      'turnTerminalEmitted',
      'retireTerminatedQueuedTurn',
      'markReplyInputConsumed',
      'scheduleConsumedQueuedTurnAdvance',
      'advanceQueuedTypeAheadTurn',
      'acknowledgeNativeInputConsumed',
      'promoteOnlyLoopsQueuedTurn',
      'emitTurnTerminal',
      'handleTrustedCodexAppMarker',
    ]) {
      scope[name] = loadWorkerFunction(name, scope);
    }

    scope.setCaptureIdentity('turn-host', 1, 'ou_user');
    scope.markActiveTurnStarted({ turnId: 'turn-host', dispatchAttempt: 1 });
    scope.queuedTypeAheadTurns.push({ turnId: 'turn-steer', dispatchAttempt: 2, turnCallerOpenId: 'ou_user' });

    expect(await scope.handleTrustedCodexAppMarker('turn_started', {
      turnId: 'turn-host',
      dispatchAttempt: 1,
      nativeSessionId: 'agy-native-1',
    })).toBe(true);

    expect(await scope.handleTrustedCodexAppMarker('antigravity_acp_consumed', {
      turnId: 'turn-host',
      dispatchAttempt: 1,
      nativeSessionId: 'agy-native-1',
    })).toBe(true);
    // Duplicate consumed is rejected idempotently.
    expect(await scope.handleTrustedCodexAppMarker('antigravity_acp_consumed', {
      turnId: 'turn-host',
      dispatchAttempt: 1,
      nativeSessionId: 'agy-native-1',
    })).toBe(false);

    expect(await scope.handleTrustedCodexAppMarker('steer_accepted', {
      turnId: 'turn-steer',
      dispatchAttempt: 2,
      hostTurnId: 'turn-host',
      hostDispatchAttempt: 1,
      acceptedAtMs: 1_000,
      nativeSessionId: 'agy-native-1',
    })).toBe(true);

    expect(sent).toContainEqual(expect.objectContaining({
      type: 'native_input_consumed',
      turnId: 'turn-host',
      dispatchAttempt: 1,
      proofKind: 'antigravity_acp_prompt',
      nativeSessionId: 'agy-native-1',
    }));
    expect(sent).toContainEqual(expect.objectContaining({
      type: 'native_input_consumed',
      turnId: 'turn-steer',
      dispatchAttempt: 2,
      proofKind: 'antigravity_acp_steer',
      nativeSessionId: 'agy-native-1',
      absorbedIntoTurnId: 'turn-host',
      absorbedIntoDispatchAttempt: 1,
    }));
    expect(sent).toContainEqual({
      type: 'steer_accepted',
      appTurnId: 'turn-host',
      turnId: 'turn-steer',
    });

    expect(await scope.handleTrustedCodexAppMarker('final', {
      turnId: 'turn-host',
      dispatchAttempt: 1,
      content: 'combined steered answer',
      steeredTurns: [{ turnId: 'turn-steer', dispatchAttempt: 2 }],
      startedAtMs: 900,
      completedAtMs: 1_200,
    })).toBe(true);

    expect(sent).toContainEqual(expect.objectContaining({
      type: 'final_output',
      turnId: 'turn-host',
      dispatchAttempt: 1,
      content: 'combined steered answer',
    }));
    expect(sent).toContainEqual(expect.objectContaining({
      type: 'turn_terminal',
      turnId: 'turn-host',
      dispatchAttempt: 1,
      status: 'completed',
      absorbedTurnIds: ['turn-steer'],
    }));
    expect(sent).toContainEqual(expect.objectContaining({
      type: 'turn_terminal',
      turnId: 'turn-steer',
      dispatchAttempt: 2,
      status: 'completed',
      absorbedIntoTurnId: 'turn-host',
      absorbedIntoDispatchAttempt: 1,
      absorbedCoverage: 'host_execution',
    }));
    expect(scope.onlyloopsRunnerState.activeTurn).toBeUndefined();
    expect(scope.queuedTypeAheadTurns).toHaveLength(0);
  });

  it('promotes queued turn on sequential turn_started and attributes post-final steered output to the steered turn', async () => {
    const sent: any[] = [];
    const sendMarkers: Array<{ turnId: string; dispatchAttempt?: number; responseKind: string; sentAtMs: number }> = [];
    const scope: Record<string, any> = {
      sessionId: 'sid-agy-acp-2',
      lastInitConfig: { cliId: 'antigravity' },
      cliAdapter: { runnerFramedInput: true },
      cliName: () => 'Antigravity',
      isCodexAppCliId: () => false,
      resolveCodexAppFinalTurnIdentity,
      runnerFinalOutcome,
      normalizeFinalUsage: () => undefined,
      bridgePostText: (text: string) => text,
      appRunnerSilenceDisposition: () => undefined,
      isNativeGatewayCoreProcess: () => false,
      readSendMarkers: () => sendMarkers,
      bridgeGateInputForTurn: (_sid: string, identity: { turnId?: string; dispatchAttempt?: number }, opts: Record<string, any>) => ({
        sessionId: 'sid-agy-acp-2',
        turnId: identity.turnId,
        dispatchAttempt: identity.dispatchAttempt,
        ...opts,
      }),
      notifyExplicitRepliesObserved: vi.fn(),
      attributableExplicitReplyMarkersForTurnWindow: () => [],
      shouldSuppressBridgeEmit: () => false,
      replyDeliveryMode: () => 'send' as const,
      rememberBridgedText: vi.fn(),
      detectUsageLimitText: () => undefined,
      emitUsageLimitFromStructuredSignal: () => false,
      backgroundWaitPayload: () => ({}),
      noteTurnOutputObserved: vi.fn(),
      flushThinkingUpdate: vi.fn(),
      currentBotmuxTurnId: undefined,
      currentBotmuxDispatchAttempt: undefined,
      currentBotmuxCallerOpenId: undefined,
      currentBotmuxLinkRefMode: undefined,
      currentVcMeetingImTurnOrigin: undefined,
      currentTurnSteerPromoted: false,
      currentPromotedAbsorbedTurn: false,
      onlyloopsRunnerState: {},
      queuedTypeAheadTurns: [],
      retiredTurnIds: new Set<string>(),
      activeTurnAuthority: new ActiveTurnAuthority(),
      emittedTurnTerminals: new TurnTerminalDeduper(),
      durableTurnInFlight: false,
      remoteRunnerRecoveredTurnInFlight: false,
      submitFailureChains: new Map(),
      cliSpawnGeneration: 1,
      cancelSubmitFailureChainForTerminal: vi.fn(),
      turnExecutionClock: { settle: () => undefined, peek: () => undefined, forget: vi.fn() },
      codexBridgeQueue: { dropPendingTurn: () => false },
      backgroundTaskTracker: { backgroundWait: () => 0, pending: () => 0, hasPendingNonPersistentMonitor: () => false },
      foldBackgroundUpdatesEnabled: () => false,
      directSubmitBindingTracker: { takeForTerminal: () => undefined },
      captureTurnFailureDiagnostics: false,
      turnFailureScreen: () => undefined,
      turnFailureDiagnostics,
      turnFailedWithoutOutput: () => false,
      recoverDeferredPromptReadyAtTurnTerminal: vi.fn(),
      redriveVisibleTurnInputAtBoundary: vi.fn(),
      terminalReleasesDurableTurn,
      inflightInputs: { onTurnStarted: vi.fn(), retireTurn: vi.fn(), onTurnComplete: vi.fn() },
      startupNativeInputSeen: false,
      lastWrittenCliInput: undefined,
      isUnsentInputReplayable: () => false,
      isValidMarkerIdentityTurnId,
      rememberQueuedTurnAdvanceForPendingReady: vi.fn(),
      writeCliPidMarker: vi.fn(),
      publishSandboxRelayCapability: vi.fn(),
      completeManagedTurnOriginRevocation: vi.fn(),
      sandboxRelayCapability: null,
      crossPrincipalIsolationOn: () => false,
      flushPending: vi.fn(),
      queueMicrotask: (fn: () => void) => queueMicrotask(fn),
      syncQueuedTurnsFromMarkerDisk: () => false,
      currentTurnHasFinalEvidence: () => false,
      cancelAntigravityFoldedReconcilePending: vi.fn(),
      rejectCodexAppControlMarker: vi.fn(),
      send: (msg: any) => sent.push(msg),
      log: vi.fn(),
    };
    scope.markTurnRetired = (turnId?: string) => { if (turnId) scope.retiredTurnIds.add(turnId); };
    scope.setCaptureIdentity = (turnId?: string, dispatchAttempt?: number, caller?: string) => {
      scope.currentBotmuxTurnId = turnId;
      scope.currentBotmuxDispatchAttempt = dispatchAttempt;
      scope.currentBotmuxCallerOpenId = caller;
    };
    for (const name of [
      'turnAuthorityIdentity',
      'adoptActiveTurnWhenIsolationOff',
      'markActiveTurnStarted',
      'releaseActiveTurnAuthority',
      'releaseTerminatedActiveTurnAuthority',
      'retireSkippedQueuedPrefix',
      'dropQueuedTurnRecord',
      'turnTerminalEmitted',
      'retireTerminatedQueuedTurn',
      'markReplyInputConsumed',
      'scheduleConsumedQueuedTurnAdvance',
      'advanceQueuedTypeAheadTurn',
      'acknowledgeNativeInputConsumed',
      'promoteOnlyLoopsQueuedTurn',
      'emitTurnTerminal',
      'handleTrustedCodexAppMarker',
    ]) {
      scope[name] = loadWorkerFunction(name, scope);
    }

    // 1. Sequential fallback: turn_started promotes queued follow-up turn.
    scope.setCaptureIdentity('turn-1', 1, 'ou_user');
    scope.markActiveTurnStarted({ turnId: 'turn-1', dispatchAttempt: 1 });
    scope.queuedTypeAheadTurns.push({ turnId: 'turn-2', dispatchAttempt: 2, turnCallerOpenId: 'ou_user' });
    expect(await scope.handleTrustedCodexAppMarker('turn_started', {
      turnId: 'turn-2',
      dispatchAttempt: 2,
      nativeSessionId: 'agy-native-2',
    })).toBe(true);
    expect(scope.currentBotmuxTurnId).toBe('turn-2');
    expect(scope.currentBotmuxDispatchAttempt).toBe(2);
    expect(scope.queuedTypeAheadTurns).toHaveLength(0);

    // 2. Host turn-2 sends explicit IM final at t=1000, then receives a late steer turn-3 at t=1100.
    // Final ACP output must attribute to turn-3 while settling turn-2 as host.
    scope.queuedTypeAheadTurns.push({ turnId: 'turn-3', dispatchAttempt: 3, turnCallerOpenId: 'ou_user' });
    sendMarkers.push({ turnId: 'turn-2', dispatchAttempt: 2, responseKind: 'final', sentAtMs: 1_000 });
    expect(await scope.handleTrustedCodexAppMarker('steer_accepted', {
      turnId: 'turn-3',
      dispatchAttempt: 3,
      hostTurnId: 'turn-2',
      hostDispatchAttempt: 2,
      acceptedAtMs: 1_100,
      nativeSessionId: 'agy-native-2',
    })).toBe(true);
    expect(await scope.handleTrustedCodexAppMarker('final', {
      turnId: 'turn-2',
      dispatchAttempt: 2,
      content: 'post-final steered reply',
      steeredTurns: [{ turnId: 'turn-3', dispatchAttempt: 3 }],
      startedAtMs: 900,
      completedAtMs: 1_300,
    })).toBe(true);

    expect(sent).toContainEqual(expect.objectContaining({
      type: 'final_output',
      turnId: 'turn-3',
      dispatchAttempt: 3,
      content: 'post-final steered reply',
    }));
    expect(sent).toContainEqual(expect.objectContaining({
      type: 'turn_terminal',
      turnId: 'turn-2',
      dispatchAttempt: 2,
      status: 'completed',
      absorbedTurnIds: ['turn-3'],
    }));
    expect(sent).toContainEqual(expect.objectContaining({
      type: 'turn_terminal',
      turnId: 'turn-3',
      dispatchAttempt: 3,
      status: 'completed',
      absorbedIntoTurnId: 'turn-2',
      absorbedIntoDispatchAttempt: 2,
      absorbedCoverage: 'host_execution',
    }));
  });
});
