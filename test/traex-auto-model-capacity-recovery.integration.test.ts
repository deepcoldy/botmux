import { writeFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { ActiveTurnAuthority } from '../src/core/active-turn-authority.js';
import { TraexAutoModelController, traexAutoModelPolicyKey } from '../src/services/traex-auto-model.js';
import { inspectPostTerminalComposer } from '../src/utils/pty-input-policy.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { workerSubmitHarness } from './helpers/worker-submit-harness.js';
import type { DaemonToWorker } from '../src/types.js';
import { t } from '../src/i18n/index.js';
import { fixture, rows, interruptionNote, interruptionNotices, modelOrderNoticeFragment, useTraexAutoModelIntegrationCleanup } from './helpers/traex-auto-model-integration.js';

useTraexAutoModelIntegrationCleanup();

describe("TraeX auto-model capacity recovery real Worker and PTY", () => {
  it('resumes exact native history through exhaustion, then runs the next input on the preferred model', async () => {
    // Composer repaint precedes the authoritative terminal by 2.4s (2x scaled
    // queueTimeoutMs). A follow-up stamped while capacity owns the pane must
    // survive that gap and still be submitted as its own turn after reset.
    const f = await fixture(true, false, true, undefined, false, undefined, false, undefined, 2_400, 0, false, true);
    f.child.send({ type: 'message', content: 'original ask', turnId: 'om_first' } satisfies DaemonToWorker);
    await f.wait(() => rows(f.submissions).length === 1, 'original submit');
    // Arrives during the queue: stays a distinct turn through both restarts.
    // A receipt on disk precedes the PTY redraw; require a visible queue frame.
    await f.wait(() => f.messages.some(message => message.type === 'screen_update'
      && message.content.includes('position 1590')), 'first model capacity viewport');
    f.child.send({ type: 'message', content: 'next ask', turnId: 'om_next' } satisfies DaemonToWorker);
    await f.wait(() => f.messages.some(message => message.type === 'user_notify' && message.message.includes('均持续排队')), 'exhaustion', 55_000);
    expect(rows(f.launches).map(row => row.model)).toEqual(['core', 'backup', 'last']);
    expect(rows(f.submissions).map(row => row.model)).toEqual(['core', 'backup', 'last']);
    expect(rows(f.submissions).filter(row => row.text.startsWith('original ask'))).toHaveLength(1);
    expect(rows(f.submissions).filter(row => row.text.startsWith('next ask'))).toHaveLength(0);
    for (const launch of rows(f.launches)) {
      expect(launch.args[0]).toBe('resume');
      expect(launch.args.at(-1)).toBe(f.nativeId);
    }
    const notices = f.messages.filter(message => message.type === 'user_notify' && message.message.includes('均持续排队')).length;
    await new Promise(resolveWait => setTimeout(resolveWait, 2_400));
    expect(rows(f.launches)).toHaveLength(3);
    expect(f.messages.filter(message => message.type === 'user_notify' && message.message.includes('均持续排队'))).toHaveLength(notices);
    writeFileSync(f.release, 'go');
    // The preferred-model relaunch (4th launch row) and the re-submission are
    // written by different steps; waiting on the submission alone races the
    // launch record under load (the row can land seconds later). Wait for
    // both durabilities, with model attribution inside the predicate: an input
    // consumed by the pre-switch 'last' process can never satisfy this, so a
    // real misroute fails by timeout instead of flaking on the launch assert.
    await f.wait(() => {
      const nextSubmissions = rows(f.submissions).filter(row => row.text.startsWith('next ask'));
      return rows(f.launches).length === 4
        && nextSubmissions.length === 1
        && nextSubmissions[0]!.model === 'core';
    }, 'next ask relaunched on the preferred model after reset', 50_000);
    expect(rows(f.launches).map(row => row.model)).toEqual(['core', 'backup', 'last', 'core']);
    expect(rows(f.submissions).filter(row => row.text.startsWith('next ask'))).toEqual([expect.objectContaining({ model: 'core' })]);
    expect(interruptionNotices(f.messages)).toHaveLength(0);
    await new Promise(resolveWait => setTimeout(resolveWait, 600));
    writeFileSync(f.crash, '1');
    await f.wait(() => f.messages.some(message => message.type === 'claude_exit'), 'preferred successor crash');
    f.child.send({ type: 'restart', reason: 'cli_crash' } satisfies DaemonToWorker);
    await f.wait(() => interruptionNotices(f.messages).length === 1, 'ordinary interruption after idle model reset');
    await f.wait(() => rows(f.submissions).length === 5, 'preferred successor restart continuation');
    expect(interruptionNotices(f.messages)[0]).toMatchObject({ turnId: 'om_next' });
    expect(rows(f.submissions)[4].text).toContain(interruptionNote());
    expect(rows(f.launches).map(row => row.model)).toEqual(['core', 'backup', 'last', 'core', 'core']);
    expect(rows(f.submissions).filter(row => row.text.includes('next ask'))).toHaveLength(1);
  }, 100_000);
  it('keeps a follow-up arriving after exhaustion (but before the terminal) out of the degraded pane', async () => {
    // Both queue-walk-off branches clear queueSinceMs at the moment of
    // exhaustion, while the pane is STILL parked on the last fallback model
    // and the predecessor turn owns it. A follow-up arriving here must be
    // tagged from the latched exhausted state plus the live queued pane — not
    // type-ahead written into "last". Composer still precedes the terminal.
    const f = await fixture(true, false, true, undefined, false, undefined, false, undefined, 2_400);
    f.child.send({ type: 'message', content: 'original ask', turnId: 'om_first' } satisfies DaemonToWorker);
    await f.wait(() => rows(f.submissions).length === 1, 'original submit');
    await f.wait(() => f.messages.some(message => message.type === 'screen_update'
      && message.content.includes('position 1590')), 'first model capacity viewport');
    await f.wait(() => f.messages.some(message => message.type === 'user_notify' && message.message.includes('均持续排队')), 'exhaustion', 55_000);
    // Only now does the follow-up arrive: exhausted latch is set, queueSinceMs
    // is cleared, but the live pane still shows the queue at the last model.
    f.child.send({ type: 'message', content: 'next ask', turnId: 'om_next' } satisfies DaemonToWorker);
    expect(rows(f.launches).map(row => row.model)).toEqual(['core', 'backup', 'last']);
    expect(rows(f.submissions).filter(row => row.text.startsWith('next ask'))).toHaveLength(0);
    const notices = f.messages.filter(message => message.type === 'user_notify' && message.message.includes('均持续排队')).length;
    await new Promise(resolveWait => setTimeout(resolveWait, 2_400));
    expect(rows(f.launches)).toHaveLength(3);
    expect(f.messages.filter(message => message.type === 'user_notify' && message.message.includes('均持续排队'))).toHaveLength(notices);
    writeFileSync(f.release, 'go');
    await f.wait(() => {
      const nextSubmissions = rows(f.submissions).filter(row => row.text.startsWith('next ask'));
      return rows(f.launches).length === 4
        && nextSubmissions.length === 1
        && nextSubmissions[0]!.model === 'core';
    }, 'next ask relaunched on the preferred model, never written to the fallback pane', 50_000);
    expect(rows(f.launches).map(row => row.model)).toEqual(['core', 'backup', 'last', 'core']);
    expect(rows(f.submissions).filter(row => row.text.startsWith('next ask'))).toEqual([expect.objectContaining({ model: 'core' })]);
  }, 100_000);
  it('holds a follow-up stamped before the capacity latch until the preferred reset', async () => {
    // The follow-up arrives right after the submit, before any screen tick
    // has seen the queue, so nothing tags it to wait behind the active turn.
    const f = await fixture(true, false, true, undefined, false, undefined, false, 'gated-first-queue', 2_400);
    f.child.send({ type: 'message', content: 'original ask', turnId: 'om_first' } satisfies DaemonToWorker);
    await f.wait(() => rows(f.submissions).length === 1, 'original submit');
    const followUpStampedAt = Date.now();
    f.child.send({ type: 'message', content: 'next ask', turnId: 'om_next' } satisfies DaemonToWorker);
    // The fake acknowledges the original submission without painting capacity.
    // Open that repaint only after the worker has queued THIS follow-up, making
    // the before-latch ordering independent of PTY/tmux speed and host load.
    await f.wait(() => f.messages.some(message => message.type === 'worker_queue_state'
      && message.pendingCount === 1
      && message.oldestEnqueuedAt !== null
      && message.oldestEnqueuedAt >= followUpStampedAt), 'follow-up queued before capacity repaint');
    writeFileSync(f.capacityPaint, 'paint');
    await f.wait(() => f.messages.some(message => message.type === 'user_notify' && message.message.includes('均持续排队')), 'exhaustion', 55_000);
    expect(rows(f.submissions).filter(row => row.text.startsWith('next ask'))).toHaveLength(0);
    writeFileSync(f.release, 'go');
    await f.wait(() => f.logs.some(line => line.includes('Holding input until the preferred-model reset; re-queuing')),
      'preferred-reset retry armed');
    if (!process.env.BOTMUX_TEST_WORKER_BINARY) {
      await f.wait(() => f.messages.some(message => message.type === 'turn_terminal'
        && message.turnId === 'om_first'), 'last model terminal');
      await f.wait(() => f.logs.some(line => line.includes('external-idle: structured terminal observed without a newer')),
        'stale terminal read holds the composer fence');
      // No new PTY edge follows this release. The existing admission retry must
      // re-read the now-current composer and drive the preferred-model reset.
      writeFileSync(f.terminalFenceRelease, 'go');
    }
    await f.wait(() => {
      const nextSubmissions = rows(f.submissions).filter(row => row.text.startsWith('next ask'));
      return rows(f.launches).length === 4
        && nextSubmissions.length === 1
        && nextSubmissions[0]!.model === 'core';
    }, 'next ask relaunched on the preferred model, never typed into the fallback pane', 50_000);
    expect(rows(f.launches).map(row => row.model)).toEqual(['core', 'backup', 'last', 'core']);
  }, 100_000);
  it('writes a redelivered turn on an exhausted fallback model restored at idle', async () => {
    // The entry check keeps a redelivered turn on the current model. The
    // preferred-reset hold must not re-queue it: the idle composer that
    // admitted it never draws another ready edge.
    const f = await fixture(true, false, true, undefined, false, undefined, false, undefined, 0, 0, false, false,
      undefined, undefined, undefined, false, true);
    writeFileSync(f.release, 'go');
    f.child.send({ type: 'message', content: 'redelivered ask', turnId: 'om_redo', dispatchAttempt: 1 } satisfies DaemonToWorker);
    await f.wait(() => rows(f.submissions).some(row => row.text.startsWith('redelivered ask')), 'redelivered turn written');
    expect(rows(f.launches).map(row => row.model)).toEqual(['last']);
    expect(rows(f.submissions).filter(row => row.text.startsWith('redelivered ask')))
      .toEqual([expect.objectContaining({ model: 'last' })]);
  }, 60_000);});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function terminalRecheckHarness(opts: { fence: boolean; authoritative: boolean }) {
  const backend = {};
  const config = { enabled: true as const, models: ['core', 'last'], reselectPerTurn: true as const,
    queueTimeoutMs: 5_000, switchCooldownMs: 5_000 };
  const controller = new TraexAutoModelController(config, {
    model: 'last', nativeSessionId: 'native', waitingOnFinalModel: true,
    policyKey: traexAutoModelPolicyKey(config),
  });
  expect(controller.awaitingPreferredModelReset()).toBe(true);
  const scope: Record<string, any> = {
    backend,
    cliSpawnGeneration: 1,
    cliRestartInProgress: false,
    postTerminalInputFence: opts.fence ? { backend, generation: 1 } : null,
    postTerminalFenceRecheckPending: false,
    renderer: { writeAndFlush: vi.fn(async () => {}) },
    bridgeJsonlPath: undefined,
    codexBridgeFallbackActive: () => false,
    cliAdapter: { postTerminalPromptFence: true, readyPattern: /❯/, busyPattern: /Working/ },
    codexBridgeQueue: { peek: () => [] },
    structuredBridgeIs: () => false,
    captureBackendScreen: () => '❯ Ask TraeCode CLI to do anything',
    inspectPostTerminalComposer,
    backendScreenEvidenceIsAuthoritativeForMutation: () => opts.authoritative,
    cliName: () => 'traex',
    log: vi.fn(),
    idleDetector: { isIdleNow: () => true },
    isPromptReady: false,
    markPromptReady: vi.fn(),
    webTerminalInputGeneration: 1,
    promptReadinessRevision: 1,
    webTerminalInputWireDirty: () => false,
    armPostTerminalInputFence: vi.fn(),
    scheduleStaleProgramStatusCheck: vi.fn(),
  };
  scope.currentPostTerminalInputFence = loadWorkerFunction('currentPostTerminalInputFence', scope);
  scope.postTerminalPromptFenceHolds = loadWorkerFunction('postTerminalPromptFenceHolds', scope);
  scope.schedulePostTerminalFenceRecheck = loadWorkerFunction('schedulePostTerminalFenceRecheck', scope);
  return { scope, controller };
}

describe('TraeX capacity terminal-fence regressions', () => {
  it('keeps the last preferred-reset retry when a terminal meets the inner drain mutex', async () => {
    const h = workerSubmitHarness();
    const { scope } = h;
    const head = scope.pendingMessages[0];
    scope.traexAutoModelRuntimeEligible = () => true;
    scope.traexAutoModelController = { awaitingPreferredModelReset: () => true };
    scope.retryTraexAutoModelAdmission = vi.fn();
    scope.schedulePostTerminalFenceRecheck = vi.fn();
    scope.cliAdapter.postTerminalPromptFence = true;
    scope.postTerminalInputIsBlocked = vi.fn()
      .mockResolvedValueOnce(false) // the pre-lock check is outside isFlushing
      .mockImplementationOnce(async () => {
        // The terminal's own re-drive meets the active drain mutex and is lost.
        expect(scope.isFlushing).toBe(true);
        await scope.flushPending();
        expect(scope.isFlushing).toBe(true);
        return true;
      });

    await h.flush();

    expect(scope.pendingMessages[0]).toBe(head);
    expect(scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    expect(scope.isFlushing).toBe(false);
    expect(scope.retryTraexAutoModelAdmission).toHaveBeenCalledOnce();
  });

  it.each([
    { name: 'no fence', fence: false, authoritative: true },
    { name: 'ZMX display-only evidence', fence: true, authoritative: false },
  ])('requires an authoritative terminal-fence episode before reset: $name', async ({ fence, authoritative }) => {
    const h = terminalRecheckHarness({ fence, authoritative });
    const { scope, controller } = h;
    Object.assign(scope, {
      pendingMessages: [{ content: 'next', turnId: 'om_next' }],
      activeTurnAuthority: new ActiveTurnAuthority(),
      queuedTypeAheadTurns: [],
      traexNativeContinuationActive: () => false,
      traexAutoModelController: controller,
      traexAutoModelRuntimeEligible: () => true,
      traexAutoModelSwitching: false,
      traexQuotaPending: undefined,
      traexAutoModelPreflightPending: undefined,
      lastInitConfig: { cliId: 'traex', cliSessionId: 'native' },
      retryTraexAutoModelAdmission: vi.fn(),
      admitTraexCatalogModelBeforeInput: () => false,
      traexAutoModelPreflightEnabled: () => false,
    });
    scope.executeTraexAutoModelSwitch = vi.fn((action: any) => controller.commitSwitch(action));
    scope.resetTraexAutoModelBeforePendingTurn = loadWorkerFunction('resetTraexAutoModelBeforePendingTurn', scope);
    scope.markPromptReady = vi.fn(() => {
      scope.isPromptReady = true;
      scope.resetTraexAutoModelBeforePendingTurn();
    });

    expect(scope.resetTraexAutoModelBeforePendingTurn()).toBe(true);
    await new Promise<void>(resolve => setImmediate(resolve));
    await new Promise<void>(resolve => setImmediate(resolve));

    expect(scope.markPromptReady).not.toHaveBeenCalled();
    expect(scope.executeTraexAutoModelSwitch).not.toHaveBeenCalled();
    expect(controller.currentModel()).toBe('last');
    expect(scope.renderer.writeAndFlush).not.toHaveBeenCalled();
    expect(scope.postTerminalFenceRecheckPending).toBe(false);
  });

  it.each(['web-generation', 'readiness-revision', 'wire-dirty'] as const)(
    'discards a stale terminal-fence recheck after %s changes', async change => {
      const h = terminalRecheckHarness({ fence: true, authoritative: true });
      const { scope } = h;
      const rendererRelease = deferred<void>();
      scope.renderer.writeAndFlush = vi.fn(() => rendererRelease.promise);
      scope.markPromptReady = vi.fn(() => { scope.isPromptReady = true; });
      const originalFence = scope.postTerminalInputFence;

      scope.schedulePostTerminalFenceRecheck('web intervention');
      expect(scope.renderer.writeAndFlush).toHaveBeenCalledOnce();
      if (change === 'web-generation') scope.webTerminalInputGeneration++;
      if (change === 'readiness-revision') scope.promptReadinessRevision++;
      if (change === 'wire-dirty') scope.webTerminalInputWireDirty = () => true;
      scope.isPromptReady = false;
      rendererRelease.resolve(undefined);
      await new Promise<void>(resolve => setImmediate(resolve));

      expect(scope.markPromptReady).not.toHaveBeenCalled();
      expect(scope.isPromptReady).toBe(false);
      expect(scope.postTerminalInputFence).toBe(originalFence);
      expect(scope.postTerminalFenceRecheckPending).toBe(false);
    });

  it.each(['web-generation', 'readiness-revision', 'wire-dirty'] as const)(
    'shares renderer stale rejection between a recheck and the input gate: %s', async change => {
    const h = terminalRecheckHarness({ fence: true, authoritative: true });
    const { scope } = h;
    const rendererRelease = deferred<void>();
    scope.renderer.writeAndFlush = vi.fn(() => rendererRelease.promise);
    scope.codexBridgeDrainAndMaybeEmit = vi.fn();
    scope.markPromptReady = vi.fn(() => { scope.isPromptReady = true; });
    scope.postTerminalInputIsBlocked = loadWorkerFunction('postTerminalInputIsBlocked', scope);
    const originalFence = scope.postTerminalInputFence;

    scope.schedulePostTerminalFenceRecheck('shared renderer');
    const firstGate = scope.postTerminalInputIsBlocked(scope.backend);
    expect(scope.renderer.writeAndFlush).toHaveBeenCalledTimes(2);
    if (change === 'web-generation') scope.webTerminalInputGeneration++;
    if (change === 'readiness-revision') scope.promptReadinessRevision++;
    if (change === 'wire-dirty') scope.webTerminalInputWireDirty = () => true;
    scope.isPromptReady = false;
    rendererRelease.resolve(undefined);
    const firstBlocked = await firstGate;
    await new Promise<void>(resolve => setImmediate(resolve));
    const staleReady = scope.isPromptReady;
    const fenceAfterStale = scope.postTerminalInputFence;
    const callsAfterStale = scope.renderer.writeAndFlush.mock.calls.length;

    // The outer retry now runs wholly inside the new web/readiness generation.
    scope.webTerminalInputWireDirty = () => false;
    scope.schedulePostTerminalFenceRecheck('new generation');
    const laterBlocked = await scope.postTerminalInputIsBlocked(scope.backend);
    await new Promise<void>(resolve => setImmediate(resolve));

    expect(firstBlocked).toBe(true);
    expect(staleReady).toBe(false);
    expect(fenceAfterStale).toBe(originalFence);
    expect(callsAfterStale).toBe(2);
    expect(laterBlocked).toBe(false);
    expect(scope.markPromptReady).toHaveBeenCalledOnce();
    expect(scope.isPromptReady).toBe(true);
    expect(scope.renderer.writeAndFlush).toHaveBeenCalledTimes(4);
    expect(scope.postTerminalInputFence).toBeNull();
  });
});
