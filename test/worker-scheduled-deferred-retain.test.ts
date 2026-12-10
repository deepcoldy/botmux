import { describe, expect, it, vi } from 'vitest';
import { workerSubmitHarness } from './helpers/worker-submit-harness.js';
import { loadWorkerFunction, loadWorkerMessageHandler } from './helpers/worker-function-harness.js';
import { ActiveTurnAuthority } from '../src/core/active-turn-authority.js';
import { PiSubmitReadyGate } from '../src/adapters/cli/pi-submit-ready.js';
import { submitTuiTextInput } from '../src/utils/tui-input-delivery.js';
import { WebTerminalInputWireState } from '../src/core/web-terminal-input-controller.js';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

type Admission = 'allow' | 'retain' | 'reject';

const scheduledTurnId = (runId: string) => `schedule:a1b2c3d4:12345678-1234-1234-1234-${runId.padStart(12, '0')}`;

/**
 * Codex defers its write preparation: flushPending keeps the dequeued item in
 * pendingMessages while the adapter prechecks, and only removes it at
 * beforeSubmit. A scheduled item whose late (write-edge) admission answers
 * `retain` therefore reaches the catch branch while it is still queued.
 */
function scheduledHarness(decisions: Array<Admission | (() => Promise<Admission>)>, deferred: boolean) {
  const h = workerSubmitHarness();
  const item = h.scope.pendingMessages[0];
  const turnId = scheduledTurnId('123456789abc');
  Object.assign(item, {
    turnId, dispatchAttempt: undefined, queueAfterActiveTurn: true,
    scheduledRun: { taskId: 'a1b2c3d4', runId: 'run-1', turnId, trigger: 'scheduler' },
  });
  const timers: Array<() => void> = [];
  let lastRetry: Promise<void> = Promise.resolve();
  Object.assign(h.scope, {
    lastInitConfig: { cliId: deferred ? 'codex' : 'traex' },
    currentCodexObservedPid: () => undefined,
    // Admission retry timers are fired by the test, never by the wall clock.
    setTimeout: (callback: () => void) => { timers.push(callback); return { unref: () => {} }; },
    clearTimeout: vi.fn(),
    requestScheduledInputAdmission: vi.fn(async () => {
      const decision = decisions.shift() ?? 'allow';
      return typeof decision === 'function' ? decision() : decision;
    }),
    flushPending: () => { lastRetry = h.flush(); return lastRetry; },
  });
  h.scope.cliAdapter.writeInputDefersPreparation = deferred;
  h.scope.cliAdapter.writeInput = vi.fn(async (
    _backend: unknown,
    _message: string,
    opts: { beforeSubmit?: () => boolean },
  ) => (deferred && opts.beforeSubmit?.() === false
    // The Codex adapter's own answer to a beforeSubmit veto.
    ? { submitted: false, submissionDisposition: 'untouched', failureReason: 'vetoed before submission' }
    : { submitted: true }));
  const rejections = (turnId: string) => h.scope.send.mock.calls
    .filter(([message]: [any]) => message.type === 'turn_input_rejected' && message.turnId === turnId).length;
  const fireRetry = async () => {
    const timer = timers.pop();
    expect(timer, 'a retained admission must arm a retry timer').toBeDefined();
    timer!();
    await lastRetry;
  };
  return { h, item, fireRetry, rejections };
}

/** Admission answer the test settles while flushPending is awaiting it;
 * `asked` resolves exactly when flushPending starts that await. */
function deferredAdmission() {
  let settle!: (decision: Admission) => void;
  let markAsked!: () => void;
  const decision = new Promise<Admission>(resolve => { settle = resolve; });
  const asked = new Promise<void>(resolve => { markAsked = resolve; });
  return { answer: () => { markAsked(); return decision; }, asked, settle };
}

describe('scheduled input retained at the write edge', () => {
  it('deferred preparation: stays queued once across repeated late retains and is written exactly once when admitted', async () => {
    // Each flush asks twice: the pre-dequeue head gate, then the write edge.
    const { h, item, fireRetry } = scheduledHarness([
      'allow', 'retain',
      'allow', 'retain',
      'allow', 'allow',
    ], true);

    await h.flush();
    expect(h.scope.pendingMessages).toEqual([item]);
    expect(h.scope.pendingMessages[0]).toBe(item);

    await fireRetry();
    expect(h.scope.pendingMessages).toEqual([item]);
    expect(h.scope.cliAdapter.writeInput).not.toHaveBeenCalled();

    await fireRetry();
    expect(h.scope.requestScheduledInputAdmission).toHaveBeenCalledTimes(6);
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);
    expect(h.scope.pendingMessages).toEqual([]);

    // Nothing left behind for a later ready edge to write a second time.
    await h.flush();
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);
  });

  it('non-deferred preparation: the dequeued item is restored on retain and still written exactly once', async () => {
    // The dedupe guard must not swallow the restore for adapters whose dequeue
    // really removed the item from pendingMessages.
    const { h, item, fireRetry } = scheduledHarness(['allow', 'retain', 'allow', 'allow'], false);

    await h.flush();
    expect(h.scope.pendingMessages).toEqual([item]);
    expect(h.scope.pendingMessages[0]).toBe(item);
    expect(h.scope.cliAdapter.writeInput).not.toHaveBeenCalled();

    await fireRetry();
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);
    expect(h.scope.pendingMessages).toEqual([]);
  });
});

describe('scheduled input rejected at the write edge', () => {
  it.each([
    ['deferred', 'allow'],
    ['deferred', 'reject'],
    ['non-deferred', 'allow'],
    ['non-deferred', 'reject'],
  ] as const)('%s preparation: rejected exactly once and never written when later admissions answer %s', async (mode, later) => {
    // Head gate allows, the write edge rejects; any further admission of the
    // same run would answer `later`.
    const { h, item, rejections } = scheduledHarness(['allow', 'reject', later, later, later, later], mode === 'deferred');

    await h.flush();
    expect(h.scope.pendingMessages).toEqual([]);
    expect(rejections(item.turnId)).toBe(1);
    expect(h.scope.cliAdapter.writeInput).not.toHaveBeenCalled();

    // A later ready edge has nothing of the rejected run left to write.
    await h.flush();
    expect(rejections(item.turnId)).toBe(1);
    expect(h.scope.cliAdapter.writeInput).not.toHaveBeenCalled();
  });
});

describe('deferred scheduled input retired by coalesce while its write-edge admission is pending', () => {
  it.each(['retain', 'reject'] as const)('a late %s neither revives nor re-rejects it, and the newer run is written', async late => {
    const edgeA = deferredAdmission();
    const { h, item: runA, rejections } = scheduledHarness(['allow', edgeA.answer, 'allow', 'allow'], true);
    const flushA = h.flush();
    // A has been parked back in the queue and is awaiting its write edge.
    await edgeA.asked;
    expect(h.scope.pendingMessages).toEqual([runA]);

    // Same task, newer run: the real enqueue-time coalesce keeps B, retires A.
    const turnB = scheduledTurnId('b');
    const runB = {
      content: 'run B', turnId: turnB, queueAfterActiveTurn: true,
      scheduledRun: { taskId: 'a1b2c3d4', runId: 'run-2', turnId: turnB, trigger: 'scheduler' },
    };
    h.scope.pendingMessages.push(runB);
    loadWorkerFunction<() => void>('coalescePendingScheduledInputs', h.scope)();
    expect(h.scope.pendingMessages).toEqual([runB]);
    expect(rejections(runA.turnId)).toBe(1);

    edgeA.settle(late);
    await flushA;
    // A stays retired: not queued again, not rejected twice, never written.
    expect(h.scope.pendingMessages).not.toContain(runA);
    expect(rejections(runA.turnId)).toBe(1);
    // The same flush moves on to B: no further ready edge is needed.
    const written = h.scope.cliAdapter.writeInput.mock.calls.map(([, message]: [unknown, string]) => message);
    expect(written).toEqual(['run B']);
    expect(rejections(turnB)).toBe(0);
    expect(h.scope.pendingMessages).toEqual([]);
  });

  it('STOP retiring it mid-admission settles it once: the cancelled write edge does not reject it again', async () => {
    const edgeA = deferredAdmission();
    const { h, item: runA, rejections } = scheduledHarness(['allow', edgeA.answer], true);
    const flushA = h.flush();
    await edgeA.asked;
    loadWorkerFunction<() => void>('discardScheduledBacklogForStop', h.scope)();
    expect(h.scope.pendingMessages).toEqual([]);
    expect(rejections(runA.turnId)).toBe(1);

    // The in-flight write was cancelled, so its edge answers reject whatever
    // the daemon said; the queue had already retired and rejected the item.
    edgeA.settle('allow');
    await flushA;
    await h.flush();
    expect(rejections(runA.turnId)).toBe(1);
    expect(h.scope.pendingMessages).toEqual([]);
    expect(h.scope.cliAdapter.writeInput).not.toHaveBeenCalled();
  });
});

/** Replace the harness's turn-authority stubs with the worker's real ones, so
 * a started-but-unwritten turn would really block the next queued input. */
function useRealTurnAuthority(scope: Record<string, any>) {
  const authority = new ActiveTurnAuthority();
  Object.assign(scope, {
    activeTurnAuthority: authority,
    crossPrincipalIsolationOn: () => false,
    baselineAntigravityFooterTasksForActiveTurn: vi.fn(),
    currentBotmuxTurnId: undefined, currentBotmuxDispatchAttempt: undefined,
    captureIdentityAnnounced: false, captureRevision: 0, workerSessionEventScope: undefined,
  });
  for (const name of ['turnAuthorityIdentity', 'adoptActiveTurnWhenIsolationOff', 'activeTurnBlocks']) {
    scope[name] = loadWorkerFunction(name, scope);
  }
  scope.markActiveTurnStarted = vi.fn(loadWorkerFunction('markActiveTurnStarted', scope));
  scope.setCaptureIdentity = vi.fn(loadWorkerFunction('setCaptureIdentity', scope));
  return authority;
}

/** Every preparation side effect that would claim `turnId` as written. */
function preparedFor(scope: Record<string, any>, turnId: string) {
  const byItem = (calls: any[][]) => calls.filter(([item]) => item?.turnId === turnId).length;
  return {
    captureIdentity: scope.setCaptureIdentity.mock.calls.filter(([id]: [string]) => id === turnId).length,
    activeTurnStarted: byItem(scope.markActiveTurnStarted.mock.calls),
    inflight: byItem(scope.inflightInputs.onWrite.mock.calls),
    written: byItem(scope.noteCliInputWritten.mock.calls),
  };
}
const NOT_PREPARED = { captureIdentity: 0, activeTurnStarted: 0, inflight: 0, written: 0 };
const PREPARED_ONCE = { captureIdentity: 1, activeTurnStarted: 1, inflight: 1, written: 1 };

describe('deferred scheduled input retired while its write-edge admission is pending, then allowed late', () => {
  it('coalesce: the retired run is never prepared, and the newer run is written in the same flush', async () => {
    const edgeA = deferredAdmission();
    const { h, item: runA, rejections } = scheduledHarness(['allow', edgeA.answer, 'allow', 'allow'], true);
    const authority = useRealTurnAuthority(h.scope);
    const flushA = h.flush();
    await edgeA.asked;
    expect(h.scope.pendingMessages).toEqual([runA]);

    const turnB = scheduledTurnId('b');
    const runB = {
      content: 'run B', turnId: turnB, queueAfterActiveTurn: true,
      scheduledRun: { taskId: 'a1b2c3d4', runId: 'run-2', turnId: turnB, trigger: 'scheduler' },
    };
    h.scope.pendingMessages.push(runB);
    loadWorkerFunction<() => void>('coalescePendingScheduledInputs', h.scope)();
    expect(h.scope.pendingMessages).toEqual([runB]);
    expect(rejections(runA.turnId)).toBe(1);

    edgeA.settle('allow');
    await flushA;
    // A left no capture identity, started authority, in-flight or written mark.
    expect(preparedFor(h.scope, runA.turnId)).toEqual(NOT_PREPARED);
    expect(rejections(runA.turnId)).toBe(1);
    expect(h.scope.pendingMessages).not.toContain(runA);
    // The very same flush moved on: B owns the authority and is the only write.
    const written = h.scope.cliAdapter.writeInput.mock.calls.map(([, message]: [unknown, string]) => message);
    expect(written).toEqual(['run B']);
    expect(preparedFor(h.scope, turnB)).toEqual(PREPARED_ONCE);
    expect(authority.snapshot()).toMatchObject({ turnId: turnB, started: true });
    expect(h.scope.cliGenerationTurnWrites).toBe(1);
    expect(rejections(turnB)).toBe(0);
    expect(h.scope.pendingMessages).toEqual([]);
  });

  it('STOP: the retired run is never prepared and is rejected exactly once', async () => {
    const edgeA = deferredAdmission();
    const { h, item: runA, rejections } = scheduledHarness(['allow', edgeA.answer], true);
    const authority = useRealTurnAuthority(h.scope);
    const flushA = h.flush();
    await edgeA.asked;
    loadWorkerFunction<() => void>('discardScheduledBacklogForStop', h.scope)();
    expect(h.scope.pendingMessages).toEqual([]);
    expect(rejections(runA.turnId)).toBe(1);

    edgeA.settle('allow');
    await flushA;
    expect(preparedFor(h.scope, runA.turnId)).toEqual(NOT_PREPARED);
    expect(authority.snapshot()).toBeUndefined();
    expect(h.scope.cliGenerationTurnWrites).toBe(0);
    expect(rejections(runA.turnId)).toBe(1);
    expect(h.scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    expect(h.scope.pendingMessages).toEqual([]);
  });

  it.each(['coalesce', 'STOP'] as const)('%s during the adapter precheck: the retired run is never prepared and the queue moves on', async retire => {
    const { h, item: runA, rejections } = scheduledHarness(['allow', 'allow', 'allow', 'allow'], true);
    const authority = useRealTurnAuthority(h.scope);
    // Codex awaits its own transcript/terminal precheck before beforeSubmit.
    let releasePrecheck!: () => void;
    let markParked!: () => void;
    const parked = new Promise<void>(resolve => { markParked = resolve; });
    const precheck = new Promise<void>(resolve => { releasePrecheck = resolve; });
    const submit = h.scope.cliAdapter.writeInput.getMockImplementation()!;
    h.scope.cliAdapter.writeInput.mockImplementationOnce(async (...args: any[]) => {
      markParked();
      await precheck;
      return submit(...args);
    });
    const flushA = h.flush();
    await parked;
    expect(h.scope.pendingMessages).toEqual([runA]);

    const turnB = scheduledTurnId('b');
    const runB = {
      content: 'run B', turnId: turnB, queueAfterActiveTurn: true,
      scheduledRun: { taskId: 'a1b2c3d4', runId: 'run-2', turnId: turnB, trigger: 'scheduler' },
    };
    if (retire === 'coalesce') {
      h.scope.pendingMessages.push(runB);
      loadWorkerFunction<() => void>('coalescePendingScheduledInputs', h.scope)();
      expect(h.scope.pendingMessages).toEqual([runB]);
    } else {
      loadWorkerFunction<() => void>('discardScheduledBacklogForStop', h.scope)();
      expect(h.scope.pendingMessages).toEqual([]);
    }
    expect(rejections(runA.turnId)).toBe(1);
    // Still parked: nothing of A may have been committed yet.
    expect(preparedFor(h.scope, runA.turnId)).toEqual(NOT_PREPARED);

    releasePrecheck();
    await flushA;
    expect(preparedFor(h.scope, runA.turnId)).toEqual(NOT_PREPARED);
    expect(rejections(runA.turnId)).toBe(1);
    expect(h.scope.pendingMessages).toEqual([]);
    if (retire === 'coalesce') {
      // Same flush, no extra ready edge: B owns the authority and is written.
      expect(preparedFor(h.scope, turnB)).toEqual(PREPARED_ONCE);
      expect(authority.snapshot()).toMatchObject({ turnId: turnB, started: true });
      expect(h.scope.cliGenerationTurnWrites).toBe(1);
      expect(rejections(turnB)).toBe(0);
    } else {
      expect(authority.snapshot()).toBeUndefined();
      expect(h.scope.cliGenerationTurnWrites).toBe(0);
    }
  });

  it.each(['coalesce', 'STOP'] as const)('TraeX picker early refusal after %s retirement adds no failure settlement', async retire => {
    const { h, item: runA, rejections } = scheduledHarness(['allow', 'allow', 'allow', 'allow'], true);
    h.scope.lastInitConfig.cliId = 'traex';
    const authority = useRealTurnAuthority(h.scope);
    Object.assign(h.scope, {
      holdNativeInputForHardBlock: vi.fn(),
      emitTurnTerminal: vi.fn(),
      dropFailedBridgeMark: vi.fn(),
    });
    let releasePrecheck!: () => void;
    let markParked!: () => void;
    const parked = new Promise<void>(resolve => { markParked = resolve; });
    const precheck = new Promise<void>(resolve => { releasePrecheck = resolve; });
    const submittedTexts: string[] = [];
    const submit = h.scope.cliAdapter.writeInput.getMockImplementation()!;
    h.scope.cliAdapter.writeInput.mockImplementation(async (...args: any[]) => {
      const result = await submit(...args);
      if (result?.submitted === true) submittedTexts.push(args[1]);
      return result;
    });
    h.scope.cliAdapter.writeInput.mockImplementationOnce(async () => {
      markParked();
      await precheck;
      return {
        submitted: false,
        submissionDisposition: 'untouched' as const,
        failureReason: 'picker refused before beforeSubmit',
      };
    });
    const flushA = h.flush();
    await parked;
    expect(h.scope.pendingMessages).toEqual([runA]);

    const turnB = scheduledTurnId('b');
    const runB = {
      content: 'run B', turnId: turnB, queueAfterActiveTurn: true,
      scheduledRun: { taskId: 'a1b2c3d4', runId: 'run-2', turnId: turnB, trigger: 'scheduler' },
    };
    if (retire === 'coalesce') {
      h.scope.pendingMessages.push(runB);
      loadWorkerFunction<() => void>('coalescePendingScheduledInputs', h.scope)();
      expect(h.scope.pendingMessages).toEqual([runB]);
    } else {
      loadWorkerFunction<() => void>('discardScheduledBacklogForStop', h.scope)();
      expect(h.scope.pendingMessages).toEqual([]);
    }
    expect(rejections(runA.turnId)).toBe(1);

    releasePrecheck();
    await flushA;
    expect(preparedFor(h.scope, runA.turnId)).toEqual(NOT_PREPARED);
    expect(rejections(runA.turnId)).toBe(1);
    expect(h.scope.emitTurnTerminal).not.toHaveBeenCalled();
    expect(h.scope.holdNativeInputForHardBlock).not.toHaveBeenCalled();
    expect(h.scope.send.mock.calls.filter(([event]: [any]) =>
      event.type === 'user_notify' || event.type === 'turn_terminal')).toEqual([]);

    if (retire === 'coalesce') {
      expect(submittedTexts).toEqual(['run B']);
      expect(preparedFor(h.scope, turnB)).toEqual(PREPARED_ONCE);
      expect(authority.snapshot()).toMatchObject({ turnId: turnB, started: true });
      expect(rejections(turnB)).toBe(0);
    } else {
      expect(submittedTexts).toEqual([]);
      expect(authority.snapshot()).toBeUndefined();
      expect(h.scope.cliGenerationTurnWrites).toBe(0);
    }
    expect(h.scope.pendingMessages).toEqual([]);
  });

  it('an admitted deferred run that keeps its queue ownership is prepared once, at beforeSubmit', async () => {
    const { h, item: runA } = scheduledHarness(['allow', 'allow'], true);
    const authority = useRealTurnAuthority(h.scope);
    const submit = h.scope.cliAdapter.writeInput.getMockImplementation()!;
    let preparedBeforeSubmit: unknown;
    h.scope.cliAdapter.writeInput.mockImplementationOnce(async (...args: any[]) => {
      preparedBeforeSubmit = preparedFor(h.scope, runA.turnId);
      return submit(...args);
    });
    await h.flush();
    expect(preparedBeforeSubmit).toEqual(NOT_PREPARED);
    expect(preparedFor(h.scope, runA.turnId)).toEqual(PREPARED_ONCE);
    expect(authority.snapshot()).toMatchObject({ turnId: runA.turnId, started: true });
    expect(h.scope.cliGenerationTurnWrites).toBe(1);
    expect(h.scope.pendingMessages).toEqual([]);
  });
});

/** Park the next adapter writeInput in its own (Codex transcript/terminal)
 * precheck, before it reaches beforeSubmit; `parked` resolves exactly then. */
function parkPrecheck(scope: Record<string, any>) {
  let release!: () => void;
  let markParked!: () => void;
  const parked = new Promise<void>(resolve => { markParked = resolve; });
  const precheck = new Promise<void>(resolve => { release = resolve; });
  const submit = scope.cliAdapter.writeInput.getMockImplementation()!;
  scope.cliAdapter.writeInput.mockImplementationOnce(async (...args: any[]) => {
    markParked();
    await precheck;
    return submit(...args);
  });
  return { parked, release };
}

/** The real interrupt_turn IPC case. The exact-turn key delivery itself only
 * concerns the running turn, never the queue, so it is stubbed. */
async function interruptCli(scope: Record<string, any>) {
  scope.handleExactTurnInterrupt = vi.fn(async () => {});
  await loadWorkerMessageHandler('interrupt_turn', scope)({ type: 'interrupt_turn', requestId: 'r', turnId: 'running' });
}

/** The real term_action IPC case for /stop's ctrlc; of handleTermAction only
 * its queue step (the scheduled-backlog STOP) runs, not the key delivery. */
async function stopCli(scope: Record<string, any>) {
  const stop = loadWorkerFunction<() => void>('discardScheduledBacklogForStop', scope);
  scope.handleTermAction = vi.fn(async (key: string) => { if (key === 'ctrlc') stop(); });
  await loadWorkerMessageHandler('term_action', scope)({ type: 'term_action', key: 'ctrlc' });
}

/** Wire the REAL handleTuiTextInput against a stubbed adapter write; the
 *  physical submit result is the only controlled variable. */
function armTuiTextInput(scope: Record<string, any>, result: unknown) {
  scope.nativeSessionForkPending = () => false;
  scope.codexCliEffortOperation = undefined;
  scope.tuiPromptBlocking = false;
  scope.KEY_TO_ANSI = {};
  scope.submitTuiTextInput = submitTuiTextInput;
  scope.strictInputHandle = (be: unknown) => be;
  scope.readinessTrackedInput = (be: unknown) => be;
  scope.revokePromptReadiness = vi.fn();
  scope.logError = vi.fn();
  scope.idleDetector.reset = vi.fn();
  scope.cliAdapter.writeInput = vi.fn(async () => result);
  return loadWorkerFunction<(keys: string[], text: string) => Promise<boolean>>('handleTuiTextInput', scope);
}

const liveIdleDetector = {
  isStartupPending: () => false, programStatusHeldWorking: () => false, programStatusHeldBusy: () => false,
  adoptPromptReady: vi.fn(), reset: vi.fn(), dispose: vi.fn(),
};

/** The real killCli({ preservePending: true }). Its teardown of process
 * services the harness does not model (watchers, sandbox, RPC, timers) runs
 * against inert stand-ins; the worker state the queue and generation live in
 * is the harness's own. */
function killCliPreservingQueue(scope: Record<string, any>) {
  // Keep the real startup gate constructor out of the generic inert teardown proxy.
  scope.PiSubmitReadyGate = PiSubmitReadyGate;
  const inert: any = new Proxy(function inertService() {}, {
    get: (_target, key) => (key === Symbol.toPrimitive ? () => 0 : inert),
    apply: () => inert,
  });
  const services = new Set(['codexAppTurnLiveness', 'codexAppReadyAuthority', 'idleDetector']);
  const teardownScope = new Proxy(scope, {
    // Language globals (undefined, Date, ...) stay real.
    has: (target, key) => typeof key === 'string' && (key in target || !(key in globalThis)),
    get: (target, key) => (typeof key !== 'string' ? (target as any)[key]
      : key in target && !services.has(key) ? target[key] : inert),
  });
  loadWorkerFunction<(opts: { preservePending: boolean }) => void>('killCli', teardownScope)({ preservePending: true });
  // No stand-in leaked into the worker state the next flush reads.
  expect(Object.values(scope)).not.toContain(inert);
  expect(scope.piSubmitReadyGate.shouldHold()).toBe(false);
}

describe('deferred scheduled input interrupted during the adapter precheck', () => {
  function interruptibleHarness(decisions: Admission[]) {
    const harness = scheduledHarness(decisions, true);
    harness.h.scope.cliInterruptGeneration = 0;
    // An untouched Codex refusal hard-blocks native input; an interrupt hold must not.
    harness.h.scope.holdNativeInputForHardBlock = vi.fn();
    const authority = useRealTurnAuthority(harness.h.scope);
    return { ...harness, authority };
  }

  it('is held unprepared in the queue, then written exactly once on the next ready edge', async () => {
    const { h, item: runA, rejections, authority } = interruptibleHarness(['allow', 'allow', 'allow', 'allow']);
    const { parked, release } = parkPrecheck(h.scope);
    const flushA = h.flush();
    await parked;
    await interruptCli(h.scope);
    expect(h.scope.cliInterruptGeneration).toBe(1);
    release();
    await flushA;

    // The precheck reached beforeSubmit and was vetoed: nothing committed.
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);
    expect(preparedFor(h.scope, runA.turnId)).toEqual(NOT_PREPARED);
    expect(authority.snapshot()).toBeUndefined();
    expect(h.scope.cliGenerationTurnWrites).toBe(0);
    expect(h.scope.pendingMessages).toEqual([runA]);
    expect(rejections(runA.turnId)).toBe(0);
    expect(h.scope.holdNativeInputForHardBlock).not.toHaveBeenCalled();

    // The next ready edge captures the post-interrupt generation and writes it.
    await h.flush();
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(2);
    expect(preparedFor(h.scope, runA.turnId)).toEqual(PREPARED_ONCE);
    expect(authority.snapshot()).toMatchObject({ turnId: runA.turnId, started: true });
    expect(h.scope.cliGenerationTurnWrites).toBe(1);
    expect(h.scope.pendingMessages).toEqual([]);
    expect(rejections(runA.turnId)).toBe(0);
  });

  it('a retained hold arms the admission retry, which writes it once', async () => {
    const { h, item: runA, fireRetry } = interruptibleHarness(['allow', 'allow', 'allow', 'allow']);
    const { parked, release } = parkPrecheck(h.scope);
    const flushA = h.flush();
    await parked;
    await interruptCli(h.scope);
    release();
    await flushA;
    expect(h.scope.pendingMessages).toEqual([runA]);

    await fireRetry();
    expect(preparedFor(h.scope, runA.turnId)).toEqual(PREPARED_ONCE);
    expect(h.scope.pendingMessages).toEqual([]);
    await h.flush();
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(2);
  });

  it('a write marked cancelled is rejected exactly once and never written', async () => {
    const { h, item: runA, rejections } = interruptibleHarness(['allow', 'allow', 'allow', 'allow']);
    const { parked, release } = parkPrecheck(h.scope);
    const flushA = h.flush();
    await parked;
    await interruptCli(h.scope);
    h.scope.cliSubmissionInFlight.scheduledWriteCancelled = true;
    release();
    await flushA;

    expect(preparedFor(h.scope, runA.turnId)).toEqual(NOT_PREPARED);
    expect(rejections(runA.turnId)).toBe(1);
    expect(h.scope.pendingMessages).toEqual([]);
    await h.flush();
    expect(rejections(runA.turnId)).toBe(1);
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);
    expect(preparedFor(h.scope, runA.turnId)).toEqual(NOT_PREPARED);
  });

  it.each(['coalesce', 'STOP'] as const)('interrupt + %s in the same window: the retired run settles once and the queue moves on', async retire => {
    const { h, item: runA, rejections, authority } = interruptibleHarness(['allow', 'allow', 'allow', 'allow']);
    const { parked, release } = parkPrecheck(h.scope);
    const flushA = h.flush();
    await parked;
    const turnB = scheduledTurnId('b');
    if (retire === 'coalesce') {
      await interruptCli(h.scope);
      h.scope.pendingMessages.push({
        content: 'run B', turnId: turnB, queueAfterActiveTurn: true,
        scheduledRun: { taskId: 'a1b2c3d4', runId: 'run-2', turnId: turnB, trigger: 'scheduler' },
      });
      loadWorkerFunction<() => void>('coalescePendingScheduledInputs', h.scope)();
    } else {
      await stopCli(h.scope);
    }
    expect(h.scope.cliInterruptGeneration).toBe(1);
    expect(rejections(runA.turnId)).toBe(1);
    release();
    await flushA;

    expect(preparedFor(h.scope, runA.turnId)).toEqual(NOT_PREPARED);
    expect(rejections(runA.turnId)).toBe(1);
    expect(h.scope.pendingMessages).toEqual([]);
    if (retire === 'coalesce') {
      // Same flush, fresh generation: B is written, not held by A's interrupt.
      expect(preparedFor(h.scope, turnB)).toEqual(PREPARED_ONCE);
      expect(authority.snapshot()).toMatchObject({ turnId: turnB, started: true });
      expect(h.scope.cliGenerationTurnWrites).toBe(1);
      expect(rejections(turnB)).toBe(0);
    } else {
      expect(authority.snapshot()).toBeUndefined();
      expect(h.scope.cliGenerationTurnWrites).toBe(0);
    }
    await h.flush();
    expect(rejections(runA.turnId)).toBe(1);
    expect(preparedFor(h.scope, runA.turnId)).toEqual(NOT_PREPARED);
  });

  it('a Web wire dirtied during the precheck holds it until the CLI is rebuilt, then it is written once', async () => {
    const { h, item: runA, rejections, fireRetry } = interruptibleHarness(['allow', 'allow', 'allow', 'allow']);
    h.scope.cliLifetimeNonce = 'dirty-runtime';
    const dirtyBackend = h.scope.backend;
    dirtyBackend.kill = vi.fn();
    const { parked, release } = parkPrecheck(h.scope);
    const flushA = h.flush();
    await parked;
    // The real partial-paste path pins the dirty mark to this exact CLI.
    loadWorkerFunction<(ws: unknown, target: unknown) => void>('markWebTerminalInputWireUncertain', h.scope)(
      { close: vi.fn() },
      { backend: h.scope.backend, lifetime: h.scope.cliLifetimeNonce, generation: h.scope.cliSpawnGeneration },
    );
    release();
    await flushA;
    expect(preparedFor(h.scope, runA.turnId)).toEqual(NOT_PREPARED);
    expect(h.scope.pendingMessages).toEqual([runA]);
    expect(rejections(runA.turnId)).toBe(0);
    expect(h.scope.holdNativeInputForHardBlock).not.toHaveBeenCalled();

    // The retry fires against the same, still dirty CLI: nothing is written.
    await fireRetry();
    expect(h.scope.pendingMessages[0]).toBe(runA);
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);
    expect(preparedFor(h.scope, runA.turnId)).toEqual(NOT_PREPARED);

    // Only rebuilding the CLI lifts the mark: the real queue-preserving
    // killCli ends this generation, then the replacement CLI comes up.
    killCliPreservingQueue(h.scope);
    expect(dirtyBackend.kill).toHaveBeenCalledTimes(1);
    expect(h.scope.cliSpawnGeneration).toBe(8);
    expect(h.scope.pendingMessages).toEqual([runA]);
    Object.assign(h.scope, {
      backend: {}, cliLifetimeNonce: 'replacement-runtime', isPromptReady: true, idleDetector: liveIdleDetector,
    });
    await h.flush();
    expect(preparedFor(h.scope, runA.turnId)).toEqual(PREPARED_ONCE);
    expect(h.scope.pendingMessages).toEqual([]);
    await h.flush();
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(2);
    expect(preparedFor(h.scope, runA.turnId)).toEqual(PREPARED_ONCE);
    expect(rejections(runA.turnId)).toBe(0);
  });

  it('a non-scheduled input is still written when the interrupt lands in its precheck', async () => {
    const { h, item, authority } = interruptibleHarness([]);
    Object.assign(item, { turnId: 'human-turn', scheduledRun: undefined, queueAfterActiveTurn: undefined });
    const { parked, release } = parkPrecheck(h.scope);
    const flushA = h.flush();
    await parked;
    await interruptCli(h.scope);
    release();
    await flushA;

    expect(h.scope.requestScheduledInputAdmission).not.toHaveBeenCalled();
    expect(preparedFor(h.scope, 'human-turn')).toEqual(PREPARED_ONCE);
    expect(authority.snapshot()).toMatchObject({ turnId: 'human-turn', started: true });
    expect(h.scope.pendingMessages).toEqual([]);
  });
});

describe('STOP after a held scheduled write armed its retry, before the retry fires', () => {
  it.each([
    ['deferred', true],
    ['non-deferred', false],
  ] as const)('%s write-edge retain: STOP retires it once and the retry writes nothing', async (_mode, deferred) => {
    const { h, item: runA, rejections, fireRetry } = scheduledHarness(['allow', 'retain', 'allow', 'allow'], deferred);
    // STOP's ctrlc bumps the interrupt generation; give it a number to bump.
    h.scope.cliInterruptGeneration = 0;
    await h.flush();
    expect(h.scope.pendingMessages).toEqual([runA]);
    expect(h.scope.scheduledAdmissionRetry?.item).toBe(runA);

    await stopCli(h.scope);
    expect(h.scope.pendingMessages).toEqual([]);
    expect(rejections(runA.turnId)).toBe(1);
    expect(h.scope.scheduledAdmissionRetry).toBeUndefined();

    await fireRetry();
    await h.flush();
    expect(h.scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    expect(h.scope.requestScheduledInputAdmission).toHaveBeenCalledTimes(2);
    expect(rejections(runA.turnId)).toBe(1);
    expect(h.scope.pendingMessages).toEqual([]);
  });

  it('precheck interrupt retain: STOP retires it once, unprepared, and the retry writes nothing', async () => {
    const harness = scheduledHarness(['allow', 'allow', 'allow', 'allow'], true);
    const { h, item: runA, rejections, fireRetry } = harness;
    h.scope.cliInterruptGeneration = 0;
    h.scope.holdNativeInputForHardBlock = vi.fn();
    const authority = useRealTurnAuthority(h.scope);
    const { parked, release } = parkPrecheck(h.scope);
    const flushA = h.flush();
    await parked;
    await interruptCli(h.scope);
    release();
    await flushA;
    expect(h.scope.pendingMessages).toEqual([runA]);
    expect(h.scope.scheduledAdmissionRetry?.item).toBe(runA);
    expect(rejections(runA.turnId)).toBe(0);

    await stopCli(h.scope);
    expect(h.scope.pendingMessages).toEqual([]);
    expect(rejections(runA.turnId)).toBe(1);
    expect(h.scope.scheduledAdmissionRetry).toBeUndefined();

    await fireRetry();
    await h.flush();
    // Only the vetoed precheck ever reached the adapter.
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);
    expect(preparedFor(h.scope, runA.turnId)).toEqual(NOT_PREPARED);
    expect(authority.snapshot()).toBeUndefined();
    expect(h.scope.cliGenerationTurnWrites).toBe(0);
    expect(rejections(runA.turnId)).toBe(1);
    expect(h.scope.pendingMessages).toEqual([]);
  });

  it('a retry that passes the head gate but is blocked before writing stays STOP-owned', async () => {
    const { h, item: runA, rejections, fireRetry } = scheduledHarness(['allow', 'retain', 'allow', 'allow'], true);
    h.scope.cliInterruptGeneration = 0;
    await h.flush();
    expect(h.scope.pendingMessages).toEqual([runA]);

    // Another turn takes the CLI while the retry's head gate awaits admission:
    // the gate admits it, consumes the retry slot, then is blocked.
    let blocked = false;
    h.scope.activeTurnBlocks = () => blocked;
    const admit = h.scope.requestScheduledInputAdmission.getMockImplementation()!;
    h.scope.requestScheduledInputAdmission.mockImplementationOnce(async (...args: any[]) => {
      blocked = true;
      return admit(...args);
    });
    await fireRetry();
    expect(h.scope.requestScheduledInputAdmission).toHaveBeenCalledTimes(3);
    expect(h.scope.scheduledAdmissionRetry).toBeUndefined();
    expect(h.scope.pendingMessages).toEqual([runA]);

    await stopCli(h.scope);
    expect(h.scope.pendingMessages).toEqual([]);
    expect(rejections(runA.turnId)).toBe(1);

    blocked = false;
    await h.flush();
    expect(h.scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    expect(rejections(runA.turnId)).toBe(1);
  });

  it('a write whose edge settles only after its CLI was replaced is not STOP-owned by the replacement CLI', async () => {
    const edgeA = deferredAdmission();
    const { h, item: runA, rejections } = scheduledHarness(['allow', edgeA.answer, 'allow', 'allow'], true);
    h.scope.cliInterruptGeneration = 0;
    h.scope.holdNativeInputForHardBlock = vi.fn();
    useRealTurnAuthority(h.scope);
    h.scope.cliLifetimeNonce = 'old-runtime';
    h.scope.backend.kill = vi.fn();
    const flushA = h.flush();
    await edgeA.asked;
    // The old CLI is rebuilt, queue preserved, while its write edge awaits.
    killCliPreservingQueue(h.scope);
    Object.assign(h.scope, {
      backend: {}, cliLifetimeNonce: 'replacement-runtime', isPromptReady: true, idleDetector: liveIdleDetector,
    });
    edgeA.settle('allow');
    await flushA;
    expect(h.scope.pendingMessages).toEqual([runA]);
    expect(h.scope.cliAdapter.writeInput).not.toHaveBeenCalled();

    // STOP on the replacement CLI, before it ever began writing A: A stays.
    await stopCli(h.scope);
    expect(h.scope.pendingMessages).toEqual([runA]);
    expect(rejections(runA.turnId)).toBe(0);

    await h.flush();
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);
    expect(h.scope.pendingMessages).toEqual([]);
    expect(rejections(runA.turnId)).toBe(0);
  });

  it('a write held on a CLI that was since replaced is not STOP-owned by the replacement CLI', async () => {
    const { h, item: runA, rejections } = scheduledHarness(['allow', 'retain', 'allow', 'allow'], true);
    h.scope.cliInterruptGeneration = 0;
    useRealTurnAuthority(h.scope);
    h.scope.cliLifetimeNonce = 'old-runtime';
    h.scope.backend.kill = vi.fn();
    await h.flush();
    expect(h.scope.pendingMessages).toEqual([runA]);

    killCliPreservingQueue(h.scope);
    Object.assign(h.scope, {
      backend: {}, cliLifetimeNonce: 'replacement-runtime', isPromptReady: true, idleDetector: liveIdleDetector,
    });
    await stopCli(h.scope);
    expect(h.scope.pendingMessages).toEqual([runA]);
    expect(rejections(runA.turnId)).toBe(0);

    await h.flush();
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);
    expect(h.scope.pendingMessages).toEqual([]);
    expect(rejections(runA.turnId)).toBe(0);
  });

  it.each([
    ['a human turn', 'human-turn'],
    ['an input without a turn id', undefined],
  ] as const)('STOP after %s jumped ahead of the held write and took the CLI leaves the held write queued', async (_label, humanTurnId) => {
    const { h, item: runA, rejections } = scheduledHarness(['allow', 'retain'], true);
    h.scope.cliInterruptGeneration = 0;
    useRealTurnAuthority(h.scope);
    // The real shared write record every writer (queue, TraeX native answer) calls.
    h.scope.writtenInputs = { noteWritten: vi.fn() };
    h.scope.noteCliInputWritten = vi.fn(loadWorkerFunction('noteCliInputWritten', h.scope));
    await h.flush();
    expect(h.scope.pendingMessages).toEqual([runA]);

    // The human input overtakes A (as promotePendingHumanInterruption would)
    // and is written; A waits behind it without ever reaching the writer.
    h.scope.pendingMessages.unshift({ content: 'human', ...(humanTurnId ? { turnId: humanTurnId } : {}) });
    h.scope.pendingInputAllowsTypeAhead = () => false;
    await h.flush();
    const written = h.scope.cliAdapter.writeInput.mock.calls.map(([, message]: [unknown, string]) => message);
    expect(written).toEqual(['human']);
    expect(h.scope.pendingMessages).toEqual([runA]);
    expect(h.scope.currentBotmuxTurnId).toBe(humanTurnId);

    // This STOP is the human's: A was not its writer.
    await stopCli(h.scope);
    expect(h.scope.pendingMessages).toEqual([runA]);
    expect(rejections(runA.turnId)).toBe(0);
  });

  it('STOP after another turn became current leaves the held write queued', async () => {
    const { h, item: runA, rejections } = scheduledHarness(['allow', 'retain'], true);
    h.scope.cliInterruptGeneration = 0;
    useRealTurnAuthority(h.scope);
    await h.flush();
    expect(h.scope.pendingMessages).toEqual([runA]);

    // A turn handed to the CLI outside this queue's writer slot.
    h.scope.setCaptureIdentity('human-turn', undefined);
    await stopCli(h.scope);
    expect(h.scope.pendingMessages).toEqual([runA]);
    expect(rejections(runA.turnId)).toBe(0);
  });

  it.each([
    ['a Web terminal submit', 'webTerminalSubmitGeneration'],
    ['a raw passthrough write', 'rawInputWriteGeneration'],
  ] as const)('STOP after %s took the CLI leaves the held write queued', async (_label, generation) => {
    const { h, item: runA, rejections } = scheduledHarness(['allow', 'retain'], true);
    Object.assign(h.scope, { cliInterruptGeneration: 0, webTerminalSubmitGeneration: 0, rawInputWriteGeneration: 0 });
    await h.flush();
    expect(h.scope.pendingMessages).toEqual([runA]);

    // noteWebTerminalInput / the raw command-line writer advance these when
    // operator bytes reach the CLI outside the queue.
    h.scope[generation] += 1;
    await stopCli(h.scope);
    expect(h.scope.pendingMessages).toEqual([runA]);
    expect(rejections(runA.turnId)).toBe(0);
  });

  it('STOP while another input is mid-write leaves the held write queued', async () => {
    const { h, item: runA, rejections } = scheduledHarness(['allow', 'retain', 'retain'], true);
    h.scope.cliInterruptGeneration = 0;
    await h.flush();
    expect(h.scope.pendingMessages).toEqual([runA]);

    h.scope.pendingMessages.unshift({ content: 'human' });
    const { parked, release } = parkPrecheck(h.scope);
    const flushHuman = h.flush();
    await parked;
    expect(h.scope.cliSubmissionInFlight?.item?.content).toBe('human');
    await stopCli(h.scope);
    expect(h.scope.pendingMessages).toContain(runA);
    expect(rejections(runA.turnId)).toBe(0);
    release();
    await flushHuman;
  });

  it('a retried write refused before it reached the CLI stays STOP-owned', async () => {
    const { h, item: runA, rejections, fireRetry } = scheduledHarness(['allow', 'retain', 'allow', 'allow'], false);
    h.scope.cliInterruptGeneration = 0;
    await h.flush();
    expect(h.scope.pendingMessages).toEqual([runA]);

    // The retry is admitted, but the prior turn's absorbed final is still
    // unresolved: preparation refuses the write and keeps A at the head.
    Object.assign(h.scope, {
      currentTurnHasFinalEvidence: () => true,
      advanceQueuedTypeAheadTurnAfterFinal: vi.fn(),
      queuedTypeAheadTurns: [{ turnId: 'absorbed', inputConsumed: true }],
    });
    await fireRetry();
    expect(h.scope.requestScheduledInputAdmission).toHaveBeenCalledTimes(4);
    expect(h.scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    expect(h.scope.pendingMessages).toEqual([runA]);

    await stopCli(h.scope);
    expect(h.scope.pendingMessages).toEqual([]);
    expect(rejections(runA.turnId)).toBe(1);
  });

  it('STOP emptying the queue while a retry awaits the post-terminal prompt fence ends that flush cleanly', async () => {
    const { h, item: runA, rejections, fireRetry } = scheduledHarness(['allow', 'retain', 'allow', 'allow'], true);
    h.scope.cliInterruptGeneration = 0;
    await h.flush();
    expect(h.scope.pendingMessages).toEqual([runA]);

    // TraeX/ZCode await their post-terminal surface before each queued write.
    h.scope.cliAdapter.postTerminalPromptFence = true;
    // The first await is flushPending's entry fence; STOP lands in the
    // per-item fence inside the drain loop.
    let fenceChecks = 0;
    h.scope.postTerminalInputIsBlocked = vi.fn(async () => {
      if (++fenceChecks === 2) await stopCli(h.scope);
      return false;
    });
    await fireRetry();
    expect(fenceChecks).toBe(2);
    expect(h.scope.pendingMessages).toEqual([]);
    expect(rejections(runA.turnId)).toBe(1);
    expect(h.scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    expect(h.scope.isFlushing).toBe(false);
  });

  it('STOP emptying the queue while a retry settles the input box ends that flush without an undefined-head crash', async () => {
    const { h, item: runA, rejections, fireRetry } = scheduledHarness(['allow', 'retain', 'allow', 'allow'], true);
    h.scope.cliInterruptGeneration = 0;
    // The first flush takes the standard write-edge retain path and records the
    // held writer before the input-box gate is ever armed.
    await h.flush();
    expect(h.scope.pendingMessages).toEqual([runA]);
    expect(h.scope.heldScheduledWrite?.item).toBe(runA);

    // The retry now reaches the opening-composer gate for the first time. STOP
    // retires the held head while settleInputBox is awaiting, then it resolves
    // as not-refused so the drain would otherwise continue into an empty queue.
    h.scope.cliAdapter.inputBoxReady = () => true;
    h.scope.backend.captureInputState = () => ({});
    h.scope.inputBoxJudgeable = () => true;
    h.scope.openingInputBoxSettled = false;
    h.scope.cliAdapter.settleInputBox = vi.fn(async () => {
      await stopCli(h.scope);
      expect(h.scope.pendingMessages).toEqual([]);
      return false;
    });

    // Before the guard this rejects with:
    // TypeError: Cannot read properties of undefined (reading 'turnId')
    await fireRetry();
    expect(h.scope.pendingMessages).toEqual([]);
    expect(rejections(runA.turnId)).toBe(1);
    expect(h.scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    expect(h.scope.isFlushing).toBe(false);
  });

  it('STOP emptying the queue while a retry awaits auto-model admission ends that flush without an undefined-head crash', async () => {
    const { h, item: runA, rejections, fireRetry } = scheduledHarness(['allow', 'retain', 'allow', 'allow'], true);
    h.scope.cliInterruptGeneration = 0;
    // Standard retain on the first flush; the auto-model gate is only armed for
    // the retry, mirroring a session that becomes auto-model eligible later.
    await h.flush();
    expect(h.scope.pendingMessages).toEqual([runA]);

    h.scope.traexAutoModelRuntimeEligible = () => true;
    h.scope.admitTraexAutoModelPendingInput = vi.fn(async () => {
      await stopCli(h.scope);
      expect(h.scope.pendingMessages).toEqual([]);
      return true; // admitted: the drain would otherwise dereference pendingMessages[0]!
    });

    // Before the guard this rejects with:
    // TypeError: Cannot read properties of undefined (reading 'traexAutoModelContinuation')
    await fireRetry();
    expect(h.scope.pendingMessages).toEqual([]);
    expect(rejections(runA.turnId)).toBe(1);
    expect(h.scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    expect(h.scope.isFlushing).toBe(false);
  });

  it('a head-gate retain never became the writer: STOP leaves it queued and the retry writes it once', async () => {
    // The pre-dequeue gate has already settled to retain; no admission is active
    // and no scheduled writer owns STOP, so the queued head remains untouched.
    const { h, item: runA, rejections, fireRetry } = scheduledHarness(['retain', 'allow', 'allow'], true);
    h.scope.cliInterruptGeneration = 0;
    await h.flush();
    expect(h.scope.pendingMessages).toEqual([runA]);
    expect(h.scope.scheduledAdmissionRetry?.item).toBe(runA);

    await stopCli(h.scope);
    expect(h.scope.pendingMessages).toEqual([runA]);
    expect(rejections(runA.turnId)).toBe(0);

    await fireRetry();
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);
    expect(h.scope.pendingMessages).toEqual([]);
    expect(rejections(runA.turnId)).toBe(0);
  });
});

describe('STOP after another input channel took the CLI while the scheduled write was held', () => {
  /** Wire the REAL flushPendingInjections against a stubbed physical command
   *  writer; the stub still runs the before-write callback exactly at the write
   *  edge, where the held slot must be invalidated. */
  function armInjectionFlush(scope: Record<string, any>) {
    const rawWrites: string[] = [];
    Object.assign(scope, {
      injectionFlushing: false,
      commandLineWritesPending: 0,
      bareShellLaunchBlocked: false,
      canStartInjectionFlush: () => true,
      awaitPtyQuiescence: vi.fn(async () => {}),
      fingerprintPromptText: (cmd: string) => cmd,
    });
    scope.idleDetector.reset = vi.fn();
    scope.sendRawCommandLineWithRecoveryFence = vi.fn(async (
      _backend: unknown, cmd: string, beforeWrite?: () => void,
    ) => { beforeWrite?.(); rawWrites.push(cmd); });
    return rawWrites;
  }

  it('a non-keepalive slash injection after the hold takes the CLI: STOP leaves the held write queued', async () => {
    const { h, item: runA, rejections } = scheduledHarness(['allow', 'retain'], true);
    h.scope.cliInterruptGeneration = 0;
    const rawWrites = armInjectionFlush(h.scope);
    await h.flush();
    expect(h.scope.pendingMessages).toEqual([runA]);

    h.scope.pendingInjections.push({ command: '/compact', barrier: false });
    await loadWorkerFunction<() => Promise<void>>('flushPendingInjections', h.scope)();
    expect(rawWrites).toEqual(['/compact']);

    await stopCli(h.scope);
    expect(h.scope.pendingMessages).toEqual([runA]);
    expect(rejections(runA.turnId)).toBe(0);
  });

  it('a keepalive injection is bot-generated and does not take the CLI: STOP still retires the held write', async () => {
    const { h, item: runA, rejections } = scheduledHarness(['allow', 'retain'], true);
    h.scope.cliInterruptGeneration = 0;
    const rawWrites = armInjectionFlush(h.scope);
    await h.flush();
    expect(h.scope.pendingMessages).toEqual([runA]);

    h.scope.pendingInjections.push({ command: '/compact', barrier: false, kind: 'keepalive' });
    await loadWorkerFunction<() => Promise<void>>('flushPendingInjections', h.scope)();
    expect(rawWrites).toEqual(['/compact']);

    await stopCli(h.scope);
    expect(h.scope.pendingMessages).toEqual([]);
    expect(rejections(runA.turnId)).toBe(1);
  });

  it('an Antigravity /btw side question after the hold opens its own conversation: STOP leaves the held write queued', async () => {
    const { h, item: runA, rejections } = scheduledHarness(['allow', 'retain'], true);
    h.scope.cliInterruptGeneration = 0;
    await h.flush();
    expect(h.scope.pendingMessages).toEqual([runA]);

    const rawWrites: string[] = [];
    Object.assign(h.scope, {
      lastInitConfig: { cliId: 'antigravity' },
      cliLifetimeNonce: 'life-1',
      inputDeliveryObservedCliSessionId: 'native-1',
      effectiveBackendType: 'pty',
      isRemoteBackendType: () => false,
      nativeSessionForkPending: () => false,
      antigravitySideQuestionPending: false,
      rawInputRestartGate: false,
      startupCommandsInProgress: false,
      startupCommandAckHold: false,
      hasRunStartupCommands: true,
      firstWriteLivenessConfirmed: true,
      hasPendingInputForFlush: () => h.scope.pendingMessages.length > 0,
      AntigravitySessionLog: class { read() { return { currentId: 'native-1', sideQuestion: undefined }; } },
      btwOverlayScreen: () => ({}),
      heldStuckPage: () => false,
      hasAntigravitySideQuestionComposer: () => true,
      firstWriteMayProceed: () => true,
      // Expire the answer poll immediately: this case only asserts the write edge.
      BTW_ANSWER_WINDOW_MS: -1,
      readAntigravitySideAnswer: () => undefined,
      delay: vi.fn(async () => {}),
    });
    h.scope.cliAdapter.runnerFramedInput = false;
    h.scope.sendRawCommandLineWithRecoveryFence = vi.fn(async (
      _backend: unknown, cmd: string, beforeWrite?: () => void,
    ) => { beforeWrite?.(); rawWrites.push(cmd); });

    await loadWorkerFunction<(msg: unknown) => Promise<void>>('handleAntigravitySideQuestion', h.scope)({
      type: 'antigravity_btw', messageId: 'm1', question: 'side question?', nativeSessionId: 'native-1',
    });
    expect(rawWrites).toEqual(['/btw side question?']);

    await stopCli(h.scope);
    expect(h.scope.pendingMessages).toEqual([runA]);
    expect(rejections(runA.turnId)).toBe(0);
  });

  /** A framed runner (minimax/atomcode/antigravity-acp) settles a raw line via
   *  writeInput. Route the REAL sendRawCommandLine through the recovery fence so
   *  its submitted:false branch throws and the injection catch runs. */
  function armFramedInjection(scope: Record<string, any>, disposition: string) {
    armInjectionFlush(scope);
    scope.sendRawCommandLine = loadWorkerFunction('sendRawCommandLine', scope);
    scope.cliAdapter.runnerFramedInput = true;
    scope.cliAdapter.writeInput = vi.fn(async () => ({
      submitted: false, submissionDisposition: disposition, failureReason: 'probe-frame-refusal',
    }));
    scope.sendRawCommandLineWithRecoveryFence = vi.fn(async (
      backend: unknown, cmd: string, beforeWrite?: () => void,
    ) => { beforeWrite?.(); await scope.sendRawCommandLine(backend, cmd); });
  }

  it('a framed untouched injection proves no byte was written: STOP still retires the held write', async () => {
    const { h, item: runA, rejections } = scheduledHarness(['allow', 'retain'], true);
    h.scope.cliInterruptGeneration = 0;
    await h.flush();
    expect(h.scope.pendingMessages).toEqual([runA]);
    const scheduledWrite = h.scope.cliAdapter.writeInput;

    armFramedInjection(h.scope, 'untouched');
    h.scope.pendingInjections.push({ command: '/compact', barrier: false });
    await loadWorkerFunction<() => Promise<void>>('flushPendingInjections', h.scope)();
    h.scope.cliAdapter.writeInput = scheduledWrite;

    // The injection provably never reached the CLI, so the held scheduled write
    // must keep its STOP ownership.
    await stopCli(h.scope);
    expect(h.scope.pendingMessages).toEqual([]);
    expect(rejections(runA.turnId)).toBe(1);
    expect(h.scope.scheduledAdmissionRetry).toBeUndefined();
    await h.flush();
    expect(scheduledWrite).not.toHaveBeenCalled();
  });

  it('a framed dirty_unknown injection may have buffered bytes: held stays invalidated, STOP leaves the write queued', async () => {
    const { h, item: runA, rejections } = scheduledHarness(['allow', 'retain'], true);
    h.scope.cliInterruptGeneration = 0;
    await h.flush();
    expect(h.scope.pendingMessages).toEqual([runA]);

    armFramedInjection(h.scope, 'dirty_unknown');
    h.scope.pendingInjections.push({ command: '/compact', barrier: false });
    await loadWorkerFunction<() => Promise<void>>('flushPendingInjections', h.scope)();

    await stopCli(h.scope);
    expect(h.scope.pendingMessages).toEqual([runA]);
    expect(rejections(runA.turnId)).toBe(0);
  });

  it('STOP arriving while a framed injection is in flight retires the held write once it settles untouched', async () => {
    const { h, item: runA, rejections } = scheduledHarness(['allow', 'retain'], true);
    h.scope.cliInterruptGeneration = 0;
    armInjectionFlush(h.scope);
    await h.flush();
    expect(h.scope.pendingMessages).toEqual([runA]);

    h.scope.sendRawCommandLine = loadWorkerFunction('sendRawCommandLine', h.scope);
    h.scope.cliAdapter.runnerFramedInput = true;
    let releaseWrite!: () => void;
    const writeInFlight = new Promise<void>(resolve => { releaseWrite = resolve; });
    h.scope.cliAdapter.writeInput = vi.fn(async () => {
      await writeInFlight;
      return { submitted: false, submissionDisposition: 'untouched', failureReason: 'probe-frame-refusal' };
    });
    h.scope.sendRawCommandLineWithRecoveryFence = vi.fn(async (
      backend: unknown, cmd: string, beforeWrite?: () => void,
    ) => { beforeWrite?.(); await h.scope.sendRawCommandLine(backend, cmd); });

    h.scope.pendingInjections.push({ command: '/compact', barrier: false });
    const flushInjections = loadWorkerFunction<() => Promise<void>>('flushPendingInjections', h.scope)();
    // The write edge has suspended the held write and the framed write is pending.
    await vi.waitFor(() => expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1));

    // STOP lands while the injection write is still in flight: it latches the
    // intent but cannot retire the (suspended) held write yet.
    await stopCli(h.scope);
    expect(h.scope.pendingMessages).toEqual([runA]);
    expect(rejections(runA.turnId)).toBe(0);

    // The untouched settlement proves nothing was written: the latched STOP now
    // retires the held write exactly once.
    releaseWrite();
    await flushInjections;
    expect(h.scope.pendingMessages).toEqual([]);
    expect(rejections(runA.turnId)).toBe(1);
    expect(h.scope.scheduledAdmissionRetry).toBeUndefined();
  });

  it('a STOP targeting another scheduled turn must not drift onto the suspended held write when the injection settles untouched', async () => {
    const { h, item: runA, rejections } = scheduledHarness(['allow', 'retain'], true);
    h.scope.cliInterruptGeneration = 0;
    armInjectionFlush(h.scope);
    await h.flush();
    expect(h.scope.pendingMessages).toEqual([runA]);

    h.scope.sendRawCommandLine = loadWorkerFunction('sendRawCommandLine', h.scope);
    h.scope.cliAdapter.runnerFramedInput = true;
    let releaseWrite!: () => void;
    const writeInFlight = new Promise<void>(resolve => { releaseWrite = resolve; });
    h.scope.cliAdapter.writeInput = vi.fn(async () => {
      await writeInFlight;
      return { submitted: false, submissionDisposition: 'untouched', failureReason: 'probe-frame-refusal' };
    });
    h.scope.sendRawCommandLineWithRecoveryFence = vi.fn(async (
      backend: unknown, cmd: string, beforeWrite?: () => void,
    ) => { beforeWrite?.(); await h.scope.sendRawCommandLine(backend, cmd); });

    h.scope.pendingInjections.push({ command: '/compact', barrier: false });
    const flushInjections = loadWorkerFunction<() => Promise<void>>('flushPendingInjections', h.scope)();
    await vi.waitFor(() => expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1));
    // A is suspended for the duration of the in-flight injection.
    expect(h.scope.heldScheduledWrite).toBeUndefined();
    expect(h.scope.suspendedHeldWrite?.held.item).toBe(runA);

    // A different scheduled TURN B (different task id) owns the capture identity
    // when STOP arrives. B is this STOP's target; the suspended A is not (and B
    // is not queued here).
    const turnB = 'schedule:b1b2c3d4:12345678-1234-1234-1234-00000000000b';
    h.scope.currentBotmuxTurnId = turnB;
    await stopCli(h.scope);
    expect(h.scope.pendingMessages).toEqual([runA]);
    expect(rejections(runA.turnId)).toBe(0);

    // B's turn ends and clears its identity before the injection settles.
    h.scope.currentBotmuxTurnId = undefined;
    releaseWrite();
    await flushInjections;

    // The untouched injection restores A's STOP ownership, but this STOP was
    // never A's: A stays queued and is never rejected.
    expect(h.scope.heldScheduledWrite?.item).toBe(runA);
    expect(h.scope.pendingMessages).toEqual([runA]);
    expect(rejections(runA.turnId)).toBe(0);
  });

  it('a latched STOP settles the exact suspended item and never drifts to a turn that became current during the write', async () => {
    const { h, item: runA, rejections } = scheduledHarness(['allow', 'retain'], true);
    h.scope.cliInterruptGeneration = 0;
    armInjectionFlush(h.scope);
    await h.flush();
    expect(h.scope.pendingMessages).toEqual([runA]);

    h.scope.sendRawCommandLine = loadWorkerFunction('sendRawCommandLine', h.scope);
    h.scope.cliAdapter.runnerFramedInput = true;
    let releaseWrite!: () => void;
    const writeInFlight = new Promise<void>(resolve => { releaseWrite = resolve; });
    h.scope.cliAdapter.writeInput = vi.fn(async () => {
      await writeInFlight;
      return { submitted: false, submissionDisposition: 'untouched', failureReason: 'probe-frame-refusal' };
    });
    h.scope.sendRawCommandLineWithRecoveryFence = vi.fn(async (
      backend: unknown, cmd: string, beforeWrite?: () => void,
    ) => { beforeWrite?.(); await h.scope.sendRawCommandLine(backend, cmd); });

    h.scope.pendingInjections.push({ command: '/compact', barrier: false });
    const flushInjections = loadWorkerFunction<() => Promise<void>>('flushPendingInjections', h.scope)();
    await vi.waitFor(() => expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1));

    // With no other scheduled turn, STOP latches the suspended A as its target.
    await stopCli(h.scope);
    expect(h.scope.suspendedHeldWrite?.stopRequested).toBe(true);

    // Before the injection settles, a different scheduled turn C becomes current
    // and queues its own item. A's captured identity no longer matches.
    const turnC = 'schedule:c1c2c3d4:12345678-1234-1234-1234-00000000000c';
    const runC = { content: 'run C', turnId: turnC, queueAfterActiveTurn: true,
      scheduledRun: { taskId: 'c1c2c3d4', runId: 'run-c', turnId: turnC, trigger: 'scheduler' } };
    h.scope.pendingMessages.push(runC);
    h.scope.currentBotmuxTurnId = turnC;

    releaseWrite();
    await flushInjections;

    // Exact-item settlement re-validates and finds A no longer current: neither
    // A nor the unrelated current turn C is retired by the latched STOP.
    expect(h.scope.pendingMessages).toEqual(expect.arrayContaining([runA, runC]));
    expect(h.scope.pendingMessages).toHaveLength(2);
    expect(rejections(runA.turnId)).toBe(0);
    expect(rejections(turnC)).toBe(0);
  });

  it('a successful TUI text input takes the CLI: STOP leaves the held scheduled write queued', async () => {
    const { h, item: runA, rejections } = scheduledHarness(['allow', 'retain'], true);
    h.scope.cliInterruptGeneration = 0;
    await h.flush();
    expect(h.scope.pendingMessages).toEqual([runA]);

    const handleTuiTextInput = armTuiTextInput(h.scope, { submitted: true });
    const ok = await handleTuiTextInput([], 'hello');
    expect(ok).toBe(true);
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);
    // The successful TUI submit displaced and then discarded the held writer.
    expect(h.scope.heldScheduledWrite).toBeUndefined();
    expect(h.scope.suspendedHeldWrite).toBeUndefined();

    await stopCli(h.scope);
    expect(h.scope.pendingMessages).toEqual([runA]);
    expect(rejections(runA.turnId)).toBe(0);
  });

  it('a TUI text input refused before any byte restores STOP ownership of the held write', async () => {
    const { h, item: runA, rejections } = scheduledHarness(['allow', 'retain'], true);
    h.scope.cliInterruptGeneration = 0;
    await h.flush();
    expect(h.scope.pendingMessages).toEqual([runA]);

    const handleTuiTextInput = armTuiTextInput(h.scope, {
      submitted: false, submissionDisposition: 'untouched', failureReason: 'pre-write refused',
    });
    const ok = await handleTuiTextInput([], 'hello');
    expect(ok).toBe(false);
    // Proven unwritten: the held writer is restored and STOP owns it again.
    expect(h.scope.heldScheduledWrite?.item).toBe(runA);
    expect(h.scope.suspendedHeldWrite).toBeUndefined();

    await stopCli(h.scope);
    expect(h.scope.pendingMessages).toEqual([]);
    expect(rejections(runA.turnId)).toBe(1);
    expect(h.scope.scheduledAdmissionRetry).toBeUndefined();
  });

  it('an Antigravity unconfirmed TUI result (no disposition, proveConsumed) stays invalidated: STOP leaves the held write queued', async () => {
    const { h, item: runA, rejections } = scheduledHarness(['allow', 'retain'], true);
    h.scope.cliInterruptGeneration = 0;
    await h.flush();
    expect(h.scope.pendingMessages).toEqual([runA]);

    // The real Antigravity unconfirmed shape (antigravity.ts): no
    // submissionDisposition, but it may already have produced USER_INPUT.
    const handleTuiTextInput = armTuiTextInput(h.scope, {
      submitted: false,
      recheck: () => false,
      proveConsumed: () => ({}),
      settleConsumed: () => {},
    });
    const ok = await handleTuiTextInput([], 'hello');
    expect(ok).toBe(false);
    // Ambiguous, not a proven zero-byte refusal: the held writer stays gone.
    expect(h.scope.heldScheduledWrite).toBeUndefined();
    expect(h.scope.suspendedHeldWrite).toBeUndefined();

    await stopCli(h.scope);
    expect(h.scope.pendingMessages).toEqual([runA]);
    expect(rejections(runA.turnId)).toBe(0);
  });

  it('a flushed_invalid TUI frame is a proven zero-byte refusal and restores STOP ownership', async () => {
    const { h, item: runA, rejections } = scheduledHarness(['allow', 'retain'], true);
    h.scope.cliInterruptGeneration = 0;
    await h.flush();
    expect(h.scope.pendingMessages).toEqual([runA]);

    const handleTuiTextInput = armTuiTextInput(h.scope, {
      submitted: false, submissionDisposition: 'flushed_invalid', failureReason: 'invalid frame',
    });
    const ok = await handleTuiTextInput([], 'hello');
    expect(ok).toBe(false);
    expect(h.scope.heldScheduledWrite?.item).toBe(runA);

    await stopCli(h.scope);
    expect(h.scope.pendingMessages).toEqual([]);
    expect(rejections(runA.turnId)).toBe(1);
  });

  it('a TUI submission settling while an injection still owns the suspended slot cannot restore or clear it', async () => {
    const { h, item: runA, rejections } = scheduledHarness(['allow', 'retain'], true);
    h.scope.cliInterruptGeneration = 0;
    armInjectionFlush(h.scope);
    await h.flush();
    expect(h.scope.pendingMessages).toEqual([runA]);

    // The injection suspends A at its write edge, then its physical write stays
    // in flight (the deferred fence does not settle yet).
    let releaseInjection!: () => void;
    const injectionInFlight = new Promise<void>(resolve => { releaseInjection = resolve; });
    h.scope.sendRawCommandLineWithRecoveryFence = vi.fn(async (
      _backend: unknown, _cmd: string, beforeWrite?: () => void,
    ) => { beforeWrite?.(); await injectionInFlight; });

    h.scope.pendingInjections.push({ command: '/compact', barrier: false });
    const flushInjections = loadWorkerFunction<() => Promise<void>>('flushPendingInjections', h.scope)();
    await vi.waitFor(() => expect(h.scope.suspendedHeldWrite?.held.item).toBe(runA));
    expect(h.scope.heldScheduledWrite).toBeUndefined();

    // A concurrent TUI submission starts after the injection already owns the
    // slot: it gets no token. Its untouched settlement must not touch the slot.
    const handleTuiTextInput = armTuiTextInput(h.scope, {
      submitted: false, submissionDisposition: 'untouched', failureReason: 'pre-write refused',
    });
    const ok = await handleTuiTextInput([], 'hello');
    expect(ok).toBe(false);
    // The injection still owns the suspended A; the foreign TUI did not restore it.
    expect(h.scope.suspendedHeldWrite?.held.item).toBe(runA);
    expect(h.scope.heldScheduledWrite).toBeUndefined();

    // The injection then succeeds: only its own token clears the slot.
    releaseInjection();
    await flushInjections;
    expect(h.scope.suspendedHeldWrite).toBeUndefined();
    expect(h.scope.heldScheduledWrite).toBeUndefined();

    // The injection really landed, so STOP must not retire the held write.
    await stopCli(h.scope);
    expect(h.scope.pendingMessages).toEqual([runA]);
    expect(rejections(runA.turnId)).toBe(0);
  });

  it('a successful token-less TUI submission invalidates the slot so a later untouched injection cannot restore the held write', async () => {
    const { h, item: runA, rejections } = scheduledHarness(['allow', 'retain'], true);
    h.scope.cliInterruptGeneration = 0;
    armInjectionFlush(h.scope);
    await h.flush();
    expect(h.scope.pendingMessages).toEqual([runA]);

    // Injection suspends A (takes the token), then its physical write stays in
    // flight. Releasing it throws a proven-unwritten error so the injection's
    // own settlement tries to restore its token.
    let releaseInjection!: () => void;
    const injectionInFlight = new Promise<void>(resolve => { releaseInjection = resolve; });
    h.scope.sendRawCommandLineWithRecoveryFence = vi.fn(async (
      _backend: unknown, _cmd: string, beforeWrite?: () => void,
    ) => {
      beforeWrite?.();
      await injectionInFlight;
      throw new h.scope.SubmissionWriteError('framed untouched', undefined, false);
    });

    h.scope.pendingInjections.push({ command: '/compact', barrier: false });
    const flushInjections = loadWorkerFunction<() => Promise<void>>('flushPendingInjections', h.scope)();
    await vi.waitFor(() => expect(h.scope.suspendedHeldWrite?.held.item).toBe(runA));

    // A concurrent TUI submit succeeds while the injection still owns the slot.
    // It gets no token, but a REAL successful operator input must invalidate the
    // held ownership regardless of token ownership.
    const handleTuiTextInput = armTuiTextInput(h.scope, { submitted: true });
    const ok = await handleTuiTextInput([], 'hello');
    expect(ok).toBe(true);

    // The injection then settles as proven-unwritten and tries to restore A.
    releaseInjection();
    await flushInjections;
    // The successful TUI already invalidated the slot: A is not restored.
    expect(h.scope.heldScheduledWrite).toBeUndefined();
    expect(h.scope.suspendedHeldWrite).toBeUndefined();

    // STOP must keep A: the TUI success, not the held write, owns the CLI now.
    await stopCli(h.scope);
    expect(h.scope.pendingMessages).toEqual([runA]);
    expect(rejections(runA.turnId)).toBe(0);
  });

  it('a successful token-less TUI submission after the injection restored A still invalidates the held writer', async () => {
    const { h, item: runA, rejections } = scheduledHarness(['allow', 'retain'], true);
    h.scope.cliInterruptGeneration = 0;
    armInjectionFlush(h.scope);
    await h.flush();
    expect(h.scope.pendingMessages).toEqual([runA]);

    // Both writes park on their own deferred edges. The injection suspends A
    // first; the TUI's suspend finds the slot occupied and gets no token.
    let releaseInjection!: () => void;
    const injectionInFlight = new Promise<void>(resolve => { releaseInjection = resolve; });
    let releaseTui!: () => void;
    const tuiInFlight = new Promise<void>(resolve => { releaseTui = resolve; });
    h.scope.sendRawCommandLineWithRecoveryFence = vi.fn(async (
      _backend: unknown, _cmd: string, beforeWrite?: () => void,
    ) => {
      beforeWrite?.();
      await injectionInFlight;
      throw new h.scope.SubmissionWriteError('framed untouched', undefined, false);
    });

    h.scope.pendingInjections.push({ command: '/compact', barrier: false });
    const flushInjections = loadWorkerFunction<() => Promise<void>>('flushPendingInjections', h.scope)();
    await vi.waitFor(() => expect(h.scope.suspendedHeldWrite?.held.item).toBe(runA));

    // TUI write parks AFTER its (token-less) suspend, before returning success.
    armTuiTextInput(h.scope, { submitted: true });
    h.scope.cliAdapter.writeInput = vi.fn(async () => {
      await tuiInFlight;
      return { submitted: true };
    });
    const handleTuiTextInput = loadWorkerFunction<(keys: string[], text: string) => Promise<boolean>>(
      'handleTuiTextInput', h.scope,
    );
    const tuiDone = handleTuiTextInput([], 'hello');
    await vi.waitFor(() => expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1));

    // Injection settles untouched first: its token restores A to the held slot.
    releaseInjection();
    await vi.waitFor(() => expect(h.scope.heldScheduledWrite?.item).toBe(runA));

    // TUI then succeeds with no token: it must still clear the restored held writer.
    releaseTui();
    const ok = await tuiDone;
    expect(ok).toBe(true);
    expect(h.scope.heldScheduledWrite).toBeUndefined();

    await stopCli(h.scope);
    expect(h.scope.pendingMessages).toEqual([runA]);
    expect(rejections(runA.turnId)).toBe(0);
  });

  it('a successful token-less non-keepalive injection invalidates the slot a TUI submission still owns', async () => {
    const { h, item: runA, rejections } = scheduledHarness(['allow', 'retain'], true);
    h.scope.cliInterruptGeneration = 0;
    armInjectionFlush(h.scope);
    await h.flush();
    expect(h.scope.pendingMessages).toEqual([runA]);
    // 1. The TUI submission suspends A first and takes the token, then parks in
    // its physical writeInput before returning.
    armTuiTextInput(h.scope, { submitted: true });
    let releaseTui!: () => void;
    const tuiInFlight = new Promise<void>(resolve => { releaseTui = resolve; });
    h.scope.cliAdapter.writeInput = vi.fn(async () => {
      await tuiInFlight;
      // It later settles as a proven zero-byte refusal.
      return { submitted: false, submissionDisposition: 'untouched', failureReason: 'pre-write refused' };
    });
    const handleTuiTextInput = loadWorkerFunction<(keys: string[], text: string) => Promise<boolean>>(
      'handleTuiTextInput', h.scope,
    );
    const tuiDone = handleTuiTextInput([], 'hello');
    await vi.waitFor(() => expect(h.scope.suspendedHeldWrite?.held.item).toBe(runA));
    expect(h.scope.heldScheduledWrite).toBeUndefined();

    // 2. A non-keepalive injection reaches its write edge second: its suspend
    // finds the slot occupied, so it gets no token — but the physical command
    // really lands successfully.
    // Stop the injection's finally from re-entering flushPending (which would
    // re-drive runA and set cliSubmissionInFlight); this case asserts slot
    // ownership only and never uses the retry timer.
    h.scope.flushPending = vi.fn();
    let injectionBeforeWriteRan = false;
    h.scope.sendRawCommandLineWithRecoveryFence = vi.fn(async (
      _backend: unknown, _cmd: string, beforeWrite?: () => void,
    ) => { beforeWrite?.(); injectionBeforeWriteRan = true; });
    h.scope.pendingInjections.push({ command: '/compact', barrier: false });
    await loadWorkerFunction<() => Promise<void>>('flushPendingInjections', h.scope)();
    expect(injectionBeforeWriteRan).toBe(true);
    // Bug: the token-less successful injection skipped invalidation, so the TUI
    // still owns a suspended slot (it must have been invalidated instead).
    expect(h.scope.suspendedHeldWrite).toBeUndefined();
    expect(h.scope.heldScheduledWrite).toBeUndefined();

    // 3. The TUI then settles untouched. With correct invalidation there is no
    // slot left for its token to restore.
    releaseTui();
    const ok = await tuiDone;
    expect(ok).toBe(false);
    expect(h.scope.heldScheduledWrite).toBeUndefined();

    // The successful /compact owns the CLI: STOP must keep the held write.
    await stopCli(h.scope);
    expect(h.scope.pendingMessages).toEqual([runA]);
    expect(rejections(runA.turnId)).toBe(0);
  });

  it('an injection that fails before reaching its write edge does not invalidate the held writer', async () => {
    const { h, item: runA, rejections } = scheduledHarness(['allow', 'retain'], true);
    h.scope.cliInterruptGeneration = 0;
    armInjectionFlush(h.scope);
    await h.flush();
    expect(h.scope.heldScheduledWrite?.item).toBe(runA);

    // The transport fails before the before-write callback ever runs, so the
    // injection neither suspends nor writes anything (literalWriteStarted false).
    h.scope.sendRawCommandLineWithRecoveryFence = vi.fn(async () => {
      throw new Error('transport down before write');
    });
    h.scope.pendingInjections.push({ command: '/compact', barrier: false });
    await loadWorkerFunction<() => Promise<void>>('flushPendingInjections', h.scope)();

    // The held writer is untouched: an early failure that never reached the write
    // edge must not invalidate STOP ownership (and never suspended the slot).
    expect(h.scope.heldScheduledWrite?.item).toBe(runA);
    expect(h.scope.suspendedHeldWrite).toBeUndefined();
    await stopCli(h.scope);
    expect(h.scope.pendingMessages).toEqual([]);
    expect(rejections(runA.turnId)).toBe(1);
  });

  it('a TUI submission whose navigation is rejected before writeInput never touches the held writer', async () => {
    const { h, item: runA, rejections } = scheduledHarness(['allow', 'retain'], true);
    h.scope.cliInterruptGeneration = 0;
    await h.flush();
    expect(h.scope.heldScheduledWrite?.item).toBe(runA);

    // Real submitTuiTextInput: the first navigation key is rejected, so it
    // returns false before writeInput is ever invoked.
    armTuiTextInput(h.scope, { submitted: true });
    h.scope.backend.sendSpecialKeys = vi.fn(() => false);
    const handleTuiTextInput = loadWorkerFunction<(keys: string[], text: string) => Promise<boolean>>(
      'handleTuiTextInput', h.scope,
    );
    const ok = await handleTuiTextInput(['Down'], 'hello');
    expect(ok).toBe(false);
    // The write edge was never reached: no adapter write, no suspend, and the
    // held writer must survive untouched.
    expect(h.scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    expect(h.scope.heldScheduledWrite?.item).toBe(runA);
    expect(h.scope.suspendedHeldWrite).toBeUndefined();

    // STOP still owns the held write: retire it once.
    await stopCli(h.scope);
    expect(h.scope.pendingMessages).toEqual([]);
    expect(rejections(runA.turnId)).toBe(1);
  });

  it('a TUI submission whose transaction throws before writeInput leaves the held writer untouched', async () => {
    const { h, item: runA, rejections } = scheduledHarness(['allow', 'retain'], true);
    h.scope.cliInterruptGeneration = 0;
    await h.flush();
    expect(h.scope.heldScheduledWrite?.item).toBe(runA);

    // The submission transaction fails before the submit callback (and thus
    // writeInput) ever runs: nothing reaches the CLI.
    armTuiTextInput(h.scope, { submitted: true });
    h.scope.runAmbiguousSubmissionTransaction = vi.fn(async () => {
      throw new Error('journal unavailable before submit');
    });
    const handleTuiTextInput = loadWorkerFunction<(keys: string[], text: string) => Promise<boolean>>(
      'handleTuiTextInput', h.scope,
    );
    const ok = await handleTuiTextInput(['Down'], 'hello');
    expect(ok).toBe(false);
    expect(h.scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    expect(h.scope.heldScheduledWrite?.item).toBe(runA);
    expect(h.scope.suspendedHeldWrite).toBeUndefined();

    await stopCli(h.scope);
    expect(h.scope.pendingMessages).toEqual([]);
    expect(rejections(runA.turnId)).toBe(1);
  });
});

describe('STOP after a tmux-attach Web terminal submitted while the scheduled write was held', () => {
  /** The REAL makeWebTerminalInputController built the way the tmux/zellij
   *  attach routes build it (countHuman=false), with the routes' own write
   *  callback: write to the attach PTY once it exists, otherwise queue through
   *  the real queueWebTerminalAttachInput. Only the PTY itself is stubbed. Such
   *  a submit does not advance webTerminalSubmitGeneration. */
  function attachController(scope: Record<string, any>, attached = true, ptyThrows = false) {
    const ws: any = { readyState: 1, once: vi.fn(), close: vi.fn() };
    const wire = new WebTerminalInputWireState();
    const ptyWrites: string[] = [];
    const cp: any = { write: (data: string) => {
      if (ptyThrows) throw new Error('attach pty write failed');
      ptyWrites.push(data);
    } };
    Object.assign(scope, {
      WebSocket: { OPEN: 1 },
      authedClients: new Set([ws]),
      workerSessionEventScope: undefined,
      cliLifetimeNonce: 'lifetime',
      codexCliEffortOperation: undefined,
      nativeSessionForkPending: () => false,
      webTerminalInputTargetCurrent: () => true,
      webTerminalInputWireState: () => wire,
      cancelDeploymentForTerminalInput: async () => true,
      noteTerminalEffortInput: vi.fn(),
      noteWebTerminalInput: vi.fn(),
      revokeDeferredClaudePtyAuthority: vi.fn(),
      supersedeBackgroundAuthorityHold: vi.fn(),
      auditTerminalInput: vi.fn(),
      recheckAfterWebInput: vi.fn(),
    });
    const queueInput = loadWorkerFunction<(...args: any[]) => false | 'queued'>('queueWebTerminalAttachInput', scope);
    const replay = loadWorkerFunction<(...args: any[]) => void>('replayWebTerminalAttachInput', scope);
    const discard = loadWorkerFunction<(queue: unknown[]) => void>('discardWebTerminalAttachInputs', scope);
    const pendingInput: unknown[] = [];
    let live = attached;
    const controller = loadWorkerFunction<(...args: any[]) => { accept(data: string): Promise<string> }>(
      'makeWebTerminalInputController', scope,
    )(ws, undefined, (target: unknown, data: string, owner: symbol, submits: boolean) => {
      if (live) { cp.write(data); return true; }
      return queueInput(ws, pendingInput, target, data, owner, submits);
    });
    return {
      controller, ptyWrites,
      startAttach: () => { live = true; replay(ws, pendingInput, cp); },
      closeBeforeAttach: () => discard(pendingInput),
    };
  }

  function heldRun() {
    const harness = scheduledHarness(['allow', 'retain'], true);
    Object.assign(harness.h.scope, { cliInterruptGeneration: 0, webTerminalSubmitGeneration: 0, rawInputWriteGeneration: 0 });
    return harness;
  }

  it('an attach submit takes the CLI: STOP leaves the held write queued', async () => {
    const { h, item: runA, rejections } = heldRun();
    await h.flush();
    expect(h.scope.heldScheduledWrite?.item).toBe(runA);

    const { controller, ptyWrites } = attachController(h.scope);
    expect(await controller.accept('hello\r')).toBe('forwarded');
    expect(ptyWrites.join('')).toBe('hello\r');
    // The attach route does not count the submit as a human Web submit.
    expect(h.scope.webTerminalSubmitGeneration).toBe(0);

    await stopCli(h.scope);
    expect(h.scope.pendingMessages).toEqual([runA]);
    expect(rejections(runA.turnId)).toBe(0);
  });

  it('an attach submit also invalidates a held write an injection has suspended', async () => {
    const { h, item: runA, rejections } = heldRun();
    await h.flush();
    const token = loadWorkerFunction<() => number | undefined>('suspendHeldForLiteralWrite', h.scope)();
    expect(h.scope.suspendedHeldWrite?.held.item).toBe(runA);

    const { controller } = attachController(h.scope);
    expect(await controller.accept('hello\r')).toBe('forwarded');
    // The injection later proves its own write untouched; nothing is left to restore.
    loadWorkerFunction<(token: number | undefined) => void>('restoreSuspendedHeldWrite', h.scope)(token);
    expect(h.scope.heldScheduledWrite).toBeUndefined();

    await stopCli(h.scope);
    expect(h.scope.pendingMessages).toEqual([runA]);
    expect(rejections(runA.turnId)).toBe(0);
  });

  it('a submit queued before the attach PTY exists takes the CLI when it is replayed', async () => {
    const { h, item: runA, rejections } = heldRun();
    await h.flush();

    const { controller, ptyWrites, startAttach } = attachController(h.scope, false);
    expect(await controller.accept('hello\r')).toBe('forwarded');
    expect(ptyWrites).toEqual([]);
    // Queued, not yet written: A is still the CLI's writer.
    expect(h.scope.heldScheduledWrite?.item).toBe(runA);

    startAttach();
    expect(ptyWrites.join('')).toBe('hello\r');
    await stopCli(h.scope);
    expect(h.scope.pendingMessages).toEqual([runA]);
    expect(rejections(runA.turnId)).toBe(0);
  });

  it('a submit discarded before the attach PTY exists never reached the CLI: STOP still retires the held write', async () => {
    const { h, item: runA, rejections } = heldRun();
    await h.flush();

    const { controller, ptyWrites, closeBeforeAttach } = attachController(h.scope, false);
    expect(await controller.accept('hello\r')).toBe('forwarded');
    closeBeforeAttach();
    expect(ptyWrites).toEqual([]);

    await stopCli(h.scope);
    expect(h.scope.pendingMessages).toEqual([]);
    expect(rejections(runA.turnId)).toBe(1);
  });

  it('a direct attach write that throws may have reached the CLI: STOP leaves the held write queued', async () => {
    const { h, item: runA, rejections } = heldRun();
    await h.flush();
    expect(h.scope.heldScheduledWrite?.item).toBe(runA);

    const { controller } = attachController(h.scope, true, true);
    expect(await controller.accept('hello\r')).toBe('failed');
    expect(h.scope.heldScheduledWrite).toBeUndefined();

    await stopCli(h.scope);
    expect(h.scope.pendingMessages).toEqual([runA]);
    expect(rejections(runA.turnId)).toBe(0);
  });

  // 源码结构护栏(K4)：两条 attach 路由的写回调内联在 startWebServer 闭包里、没有可导出的行为
  // seam，而上面的用例只能复制该回调，钉不住真实路由。这里机器校验 tmux/zellij 两条路由都把
  // 控制器第 4 参 maySubmit 原样传给 queueWebTerminalAttachInput 的第 6 参，守住排队记录的
  // submits 接线，replay 才能在真实写出处失效 held 定时写入。
  it('every attach route passes the controller\'s maySubmit through to its pre-attach queue', () => {
    // The tests above copy the routes' write callback; this pins the real
    // routes in src/worker.ts to the same pass-through.
    const source = ts.createSourceFile('worker.ts', readFileSync(new URL('../src/worker.ts', import.meta.url), 'utf8'),
      ts.ScriptTarget.Latest, true);
    const routes: Array<{ line: number; passesSubmits: boolean }> = [];
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)
        && node.expression.text === 'makeWebTerminalInputController') {
        const callback = node.arguments[2];
        let queueCall: ts.CallExpression | undefined;
        const findQueue = (child: ts.Node): void => {
          if (ts.isCallExpression(child) && ts.isIdentifier(child.expression)
            && child.expression.text === 'queueWebTerminalAttachInput') queueCall = child;
          else ts.forEachChild(child, findQueue);
        };
        if (callback) findQueue(callback);
        if (callback && queueCall && ts.isArrowFunction(callback)) {
          const submits = callback.parameters[3]?.name;
          const passed = queueCall.arguments[5];
          routes.push({
            line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
            passesSubmits: !!submits && ts.isIdentifier(submits) && !!passed && ts.isIdentifier(passed)
              && passed.text === submits.text,
          });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    // tmux attach and zellij attach.
    expect(routes.length).toBeGreaterThanOrEqual(2);
    for (const route of routes) expect(route, `attach route at src/worker.ts:${route.line}`).toMatchObject({ passesSubmits: true });
  });

  it('attach keystrokes that do not submit leave the held write STOP-owned', async () => {
    const { h, item: runA, rejections } = heldRun();
    await h.flush();

    const { controller, ptyWrites } = attachController(h.scope);
    expect(await controller.accept('hel')).toBe('forwarded');
    expect(ptyWrites.join('')).toBe('hel');
    expect(h.scope.heldScheduledWrite?.item).toBe(runA);

    await stopCli(h.scope);
    expect(h.scope.pendingMessages).toEqual([]);
    expect(rejections(runA.turnId)).toBe(1);
  });
});

describe('STOP after a finished scheduled turn left its capture identity behind', () => {
  const turnT = 'schedule:feedbeef:12345678-1234-1234-1234-0000000000ff';

  /** Scheduled run T (another task) is written through the real flushPending
   *  and finishes: prompt_ready releases its turn authority, but the capture
   *  identity stays on T until the next write. A's admissions then answer
   *  `answersForA` in order. */
  async function afterFinishedScheduledTurn(deferred: boolean, answersForA: Array<Admission | (() => Promise<Admission>)>) {
    const harness = scheduledHarness([], deferred);
    const { h, item: runA } = harness;
    h.scope.cliInterruptGeneration = 0;
    const authority = useRealTurnAuthority(h.scope);
    const runT = {
      content: 'run T', turnId: turnT, queueAfterActiveTurn: true,
      scheduledRun: { taskId: 'feedbeef', runId: 'run-t', turnId: turnT, trigger: 'scheduler' },
    };
    h.scope.requestScheduledInputAdmission = vi.fn(async (item: unknown) => {
      if (item !== runA) return 'allow';
      const answer = answersForA.shift() ?? 'allow';
      return typeof answer === 'function' ? answer() : answer;
    });
    h.scope.pendingMessages.splice(0, Infinity, runT);
    await h.flush();
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);
    expect(h.scope.currentBotmuxTurnId).toBe(turnT);
    // prompt_ready released T's authority; its capture identity remains.
    authority.clear();
    // A later run of T's task waiting in the queue is not STOP's target.
    const turnT2 = 'schedule:feedbeef:12345678-1234-1234-1234-0000000000fe';
    const runT2 = {
      content: 'run T2', turnId: turnT2, queueAfterActiveTurn: true,
      scheduledRun: { taskId: 'feedbeef', runId: 'run-t2', turnId: turnT2, trigger: 'scheduler' },
    };
    return { ...harness, authority, runT2 };
  }

  it.each([
    ['deferred', true],
    ['non-deferred', false],
  ] as const)('%s: STOP while A\'s first write awaits its write-edge admission cancels A, not the finished turn', async (_mode, deferred) => {
    const edge = deferredAdmission();
    const { h, item: runA, rejections, runT2 } = await afterFinishedScheduledTurn(deferred, ['allow', edge.answer]);
    h.scope.pendingMessages.push(runA, runT2);
    const flushA = h.flush();
    await edge.asked;
    expect(h.scope.cliSubmissionInFlight?.item).toBe(runA);
    expect(h.scope.currentBotmuxTurnId).toBe(turnT);

    await stopCli(h.scope);
    edge.settle('allow');
    await flushA;
    expect(h.scope.cliAdapter.writeInput.mock.calls.map(([, message]: [unknown, string]) => message)).not.toContain('payload');
    expect(rejections(runA.turnId)).toBe(1);
    expect(rejections(runT2.turnId)).toBe(0);
  });

  it.each([
    ['deferred', true],
    ['non-deferred', false],
  ] as const)('%s: STOP during the head gate\'s first admission retires A once, not the residual turn', async (_mode, deferred) => {
    const edge = deferredAdmission();
    const { h, item: runA, rejections, runT2 } = await afterFinishedScheduledTurn(deferred, [edge.answer]);
    h.scope.pendingMessages.push(runA, runT2);
    const flushA = h.flush();
    await edge.asked;
    // The pre-dequeue gate has no in-flight writer or held slot yet.
    expect(h.scope.cliSubmissionInFlight).toBeNull();
    expect(h.scope.heldScheduledWrite).toBeUndefined();
    expect(h.scope.currentBotmuxTurnId).toBe(turnT);

    await stopCli(h.scope);
    expect(h.scope.pendingMessages).toEqual([runT2]);
    expect(rejections(runA.turnId)).toBe(1);
    expect(rejections(runT2.turnId)).toBe(0);

    // Even a late allow cannot revive A or settle its receipt a second time.
    edge.settle('allow');
    await flushA;
    expect(h.scope.cliAdapter.writeInput.mock.calls.map(([, message]: [unknown, string]) => message)).not.toContain('payload');
    expect(rejections(runA.turnId)).toBe(1);
    expect(rejections(runT2.turnId)).toBe(0);
  });

  it('STOP during a head-gate retry admission retires A once and preserves the unrelated run', async () => {
    const edge = deferredAdmission();
    const { h, item: runA, rejections, runT2, fireRetry } = await afterFinishedScheduledTurn(false, ['retain', edge.answer]);
    h.scope.pendingMessages.push(runA, runT2);
    await h.flush();
    expect(h.scope.scheduledAdmissionRetry?.item).toBe(runA);

    const retry = fireRetry();
    await edge.asked;
    expect(h.scope.cliSubmissionInFlight).toBeNull();
    await stopCli(h.scope);
    expect(h.scope.pendingMessages).toEqual([runT2]);
    expect(rejections(runA.turnId)).toBe(1);

    edge.settle('allow');
    await retry;
    expect(h.scope.cliAdapter.writeInput.mock.calls.map(([, message]: [unknown, string]) => message)).not.toContain('payload');
    expect(rejections(runA.turnId)).toBe(1);
    expect(rejections(runT2.turnId)).toBe(0);
  });

  it('a stopped head admission cannot re-expose the residual identity after its late answer settles', async () => {
    const edge = deferredAdmission();
    const { h, item: runA, rejections, runT2 } = await afterFinishedScheduledTurn(true, [edge.answer]);
    h.scope.pendingMessages.push(runA, runT2);
    const flushA = h.flush();
    await edge.asked;

    await stopCli(h.scope);
    // While the stopped admission is still pending, repeated STOP also stays on A.
    await stopCli(h.scope);
    expect(h.scope.pendingMessages).toEqual([runT2]);
    expect(rejections(runA.turnId)).toBe(1);

    // A real interrupt also revokes the ready edge. Make the old head-gate
    // continuation stale so it cannot accidentally hide the next selection by
    // admitting T2 before the third STOP.
    h.scope.promptReadinessRevision++;
    edge.settle('allow');
    await flushA;
    expect(h.scope.pendingMessages).toEqual([runT2]);

    await stopCli(h.scope);
    expect(h.scope.pendingMessages).toEqual([runT2]);
    expect(rejections(runA.turnId)).toBe(1);
    expect(rejections(runT2.turnId)).toBe(0);
  });

  it('a retained head-gate writer between retries does not divert STOP to the residual turn', async () => {
    const { h, item: runA, rejections, runT2 } = await afterFinishedScheduledTurn(true, ['retain']);
    h.scope.pendingMessages.push(runA, runT2);
    await h.flush();
    expect(h.scope.scheduledAdmissionRetry?.item).toBe(runA);

    await stopCli(h.scope);
    // Unlike an active admission, the retained head never became the writer.
    // Both it and the unrelated T2 therefore remain queued without receipts.
    expect(h.scope.pendingMessages).toEqual([runA, runT2]);
    expect(h.scope.scheduledAdmissionRetry?.item).toBe(runA);
    expect(rejections(runA.turnId)).toBe(0);
    expect(rejections(runT2.turnId)).toBe(0);
  });

  it('non-deferred: STOP while a held write\'s retry awaits its write-edge admission cancels it, not the finished turn', async () => {
    const edge = deferredAdmission();
    const { h, item: runA, rejections, runT2, fireRetry } = await afterFinishedScheduledTurn(false, ['allow', 'retain', 'allow', edge.answer]);
    h.scope.pendingMessages.push(runA, runT2);
    await h.flush();
    expect(h.scope.heldScheduledWrite?.item).toBe(runA);
    const retry = fireRetry();
    await edge.asked;
    // The retry dequeued A: it is the in-flight writer, no longer queued.
    expect(h.scope.cliSubmissionInFlight?.item).toBe(runA);
    expect(h.scope.pendingMessages).not.toContain(runA);

    await stopCli(h.scope);
    edge.settle('allow');
    await retry;
    expect(h.scope.cliAdapter.writeInput.mock.calls.map(([, message]: [unknown, string]) => message)).not.toContain('payload');
    expect(rejections(runA.turnId)).toBe(1);
    expect(rejections(runT2.turnId)).toBe(0);
  });

  it('a successful TUI write invalidates an active head admission without exposing residual T', async () => {
    const edge = deferredAdmission();
    const { h, item: runA, rejections, runT2 } = await afterFinishedScheduledTurn(true, [edge.answer]);
    h.scope.pendingMessages.push(runA, runT2);
    const flushA = h.flush();
    await edge.asked;

    const handleTuiTextInput = armTuiTextInput(h.scope, { submitted: true });
    expect(await handleTuiTextInput([], 'operator answer')).toBe(true);
    expect(h.scope.suspendedHeldWrite).toBeUndefined();
    await stopCli(h.scope);

    // The operator input, not A, took the CLI. Neither queued item is STOP's target.
    expect(h.scope.pendingMessages).toEqual([runA, runT2]);
    expect(rejections(runA.turnId)).toBe(0);
    expect(rejections(runT2.turnId)).toBe(0);

    edge.settle('allow');
    await flushA;
    expect(h.scope.cliAdapter.writeInput.mock.calls.map(([, message]: [unknown, string]) => message))
      .not.toContain('payload');
    expect(rejections(runA.turnId)).toBe(0);
    expect(rejections(runT2.turnId)).toBe(0);
  });

  it('STOP during a TUI write latches the suspended head admission and retires it after untouched settlement', async () => {
    const edge = deferredAdmission();
    const { h, item: runA, rejections, runT2 } = await afterFinishedScheduledTurn(true, [edge.answer]);
    h.scope.pendingMessages.push(runA, runT2);
    const flushA = h.flush();
    let flushSettled = false;
    void flushA.then(() => { flushSettled = true; });
    await edge.asked;
    armTuiTextInput(h.scope, undefined);
    let releaseTui!: () => void;
    let markTuiWrite!: () => void;
    const tuiWrite = new Promise<void>(resolve => { releaseTui = resolve; });
    const tuiStarted = new Promise<void>(resolve => { markTuiWrite = resolve; });
    h.scope.cliAdapter.writeInput = vi.fn(async () => {
      markTuiWrite();
      await tuiWrite;
      return { submitted: false, submissionDisposition: 'untouched', failureReason: 'zero bytes' };
    });
    const handleTuiTextInput = loadWorkerFunction<(keys: string[], text: string) => Promise<boolean>>(
      'handleTuiTextInput', h.scope,
    );
    const tuiDone = handleTuiTextInput([], 'operator answer');
    await tuiStarted;

    await stopCli(h.scope);
    // The TUI write is still in flight: STOP is latched, not applied early.
    expect(h.scope.pendingMessages).toEqual([runA, runT2]);
    expect(rejections(runA.turnId)).toBe(0);

    // The host answer arrives first, but cannot settle around the literal write.
    h.scope.promptReadinessRevision++;
    edge.settle('allow');
    await Promise.resolve(); await Promise.resolve();
    expect(flushSettled).toBe(false);
    expect(h.scope.pendingMessages).toEqual([runA, runT2]);
    expect(rejections(runA.turnId)).toBe(0);

    releaseTui();
    expect(await tuiDone).toBe(false);
    // Proven untouched restores A, then the latched STOP retires exactly it —
    // even though the host-side admission record has already settled.
    expect(h.scope.pendingMessages).toEqual([runT2]);
    expect(rejections(runA.turnId)).toBe(1);
    expect(rejections(runT2.turnId)).toBe(0);

    await flushA;
    expect(rejections(runA.turnId)).toBe(1);
    expect(rejections(runT2.turnId)).toBe(0);
  });

  it.each(['success', 'ambiguous'] as const)('an early late allow cannot reject a suspended head admission when TUI is %s', async outcome => {
    const edge = deferredAdmission();
    const { h, item: runA, rejections, runT2 } = await afterFinishedScheduledTurn(true, [edge.answer]);
    h.scope.pendingMessages.push(runA, runT2);
    const flushA = h.flush();
    await edge.asked;

    armTuiTextInput(h.scope, undefined);
    let releaseTui!: (result: any) => void;
    let markTuiWrite!: () => void;
    const tuiWrite = new Promise<any>(resolve => { releaseTui = resolve; });
    const tuiStarted = new Promise<void>(resolve => { markTuiWrite = resolve; });
    h.scope.cliAdapter.writeInput = vi.fn(async () => { markTuiWrite(); return tuiWrite; });
    const handleTuiTextInput = loadWorkerFunction<(keys: string[], text: string) => Promise<boolean>>(
      'handleTuiTextInput', h.scope,
    );
    const tuiDone = handleTuiTextInput([], 'operator answer');
    await tuiStarted;
    await stopCli(h.scope);
    edge.settle('allow');
    await Promise.resolve(); await Promise.resolve();
    expect(rejections(runA.turnId)).toBe(0);

    releaseTui(outcome === 'success'
      ? { submitted: true }
      : { submitted: false, failureReason: 'unconfirmed' });
    expect(await tuiDone).toBe(outcome === 'success');
    await flushA;
    expect(h.scope.pendingMessages).toEqual([runA, runT2]);
    expect(h.scope.cliAdapter.writeInput.mock.calls.map(([, message]: [unknown, string]) => message))
      .not.toContain('payload');
    expect(rejections(runA.turnId)).toBe(0);
    expect(rejections(runT2.turnId)).toBe(0);
  });

  /** ...and A is then held back into the queue at its write edge. */
  async function heldAfterFinishedScheduledTurn(deferred = true) {
    const harness = await afterFinishedScheduledTurn(deferred, ['allow', 'retain']);
    const { h, item: runA } = harness;
    h.scope.pendingMessages.push(runA);
    await h.flush();
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);
    expect(h.scope.pendingMessages).toEqual([runA]);
    expect(h.scope.heldScheduledWrite?.item).toBe(runA);
    expect(h.scope.currentBotmuxTurnId).toBe(turnT);
    return harness;
  }

  it.each([
    ['deferred', true],
    ['non-deferred', false],
  ] as const)('%s: STOP retires the held write, not the finished turn named by the residual identity', async (_mode, deferred) => {
    const { h, item: runA, rejections, runT2 } = await heldAfterFinishedScheduledTurn(deferred);
    h.scope.pendingMessages.push(runT2);

    await stopCli(h.scope);
    expect(h.scope.pendingMessages).toEqual([runT2]);
    expect(rejections(runA.turnId)).toBe(1);
    expect(rejections(runT2.turnId)).toBe(0);
    expect(rejections(turnT)).toBe(0);
  });

  it('a STOP latched on the suspended held write is not diverted by the residual identity', async () => {
    const { h, item: runA, rejections } = await heldAfterFinishedScheduledTurn();
    const token = loadWorkerFunction<() => number | undefined>('suspendHeldForLiteralWrite', h.scope)();
    await stopCli(h.scope);
    expect(h.scope.suspendedHeldWrite?.stopRequested).toBe(true);
    // The injection settles untouched: the latched STOP retires A exactly once.
    loadWorkerFunction<(token: number | undefined) => void>('restoreSuspendedHeldWrite', h.scope)(token);
    expect(h.scope.pendingMessages).toEqual([]);
    expect(rejections(runA.turnId)).toBe(1);
  });

  it('a scheduled turn that still holds the active-turn authority stays STOP\'s target', async () => {
    const { h, item: runA, rejections, authority } = await heldAfterFinishedScheduledTurn();
    // T is live again (for example, a background wake) under the same identity.
    expect(authority.reserve({ turnId: turnT })).toBe(true);

    await stopCli(h.scope);
    expect(h.scope.pendingMessages).toEqual([runA]);
    expect(rejections(runA.turnId)).toBe(0);
  });

  it('a stale held slot cannot suppress the new current scheduled identity after CLI replacement', async () => {
    const { h, item: runA, rejections, runT2 } = await heldAfterFinishedScheduledTurn();
    h.scope.pendingMessages.push(runT2);
    h.scope.backend.kill = vi.fn();
    killCliPreservingQueue(h.scope);
    expect(h.scope.heldScheduledWrite?.generation).not.toBe(h.scope.cliSpawnGeneration);

    // The replacement has not started a turn; a new capture identity can still
    // arrive from queued-turn promotion while the old held slot remains stale.
    h.scope.backend = {};
    h.scope.setCaptureIdentity(runT2.turnId, undefined);
    await stopCli(h.scope);

    // The stale A slot supplies no residual evidence: STOP owns current T2.
    expect(h.scope.pendingMessages).toEqual([runA]);
    expect(rejections(runT2.turnId)).toBe(1);
    expect(rejections(runA.turnId)).toBe(0);
  });

  it('a held dashboard manual run STOP cannot retire does not make the finished identity residual', async () => {
    const { h, item: runA, rejections, runT2 } = await afterFinishedScheduledTurn(true, ['allow', 'retain']);
    runA.scheduledRun = { ...runA.scheduledRun, trigger: 'dashboard' };
    h.scope.pendingMessages.push(runA, runT2);
    await h.flush();
    expect(h.scope.heldScheduledWrite?.item).toBe(runA);

    await stopCli(h.scope);
    // STOP keeps its existing target, T's automatic backlog; the manual run stays.
    expect(h.scope.pendingMessages).toEqual([runA]);
    expect(rejections(runA.turnId)).toBe(0);
    expect(rejections(runT2.turnId)).toBe(1);
  });

  it('a held slot from a replaced CLI does not make a finished scheduled identity residual', async () => {
    const { h, item: runA, rejections } = scheduledHarness(['allow', 'retain'], true);
    h.scope.cliInterruptGeneration = 0;
    const authority = useRealTurnAuthority(h.scope);
    await h.flush();
    expect(h.scope.heldScheduledWrite?.item).toBe(runA);
    // The CLI was replaced; scheduled turn T ran and finished on it, and a
    // later run of T's task waits in the queue.
    h.scope.cliSpawnGeneration += 1;
    h.scope.setCaptureIdentity(turnT, undefined);
    expect(authority.snapshot()).toBeUndefined();
    const turnT2 = 'schedule:feedbeef:12345678-1234-1234-1234-0000000000fe';
    const runT2 = {
      content: 'run T2', turnId: turnT2, queueAfterActiveTurn: true,
      scheduledRun: { taskId: 'feedbeef', runId: 'run-t2', turnId: turnT2, trigger: 'scheduler' },
    };
    h.scope.pendingMessages.push(runT2);

    await stopCli(h.scope);
    // The stale hold is no writer: STOP keeps its existing target, T's backlog.
    expect(h.scope.pendingMessages).toEqual([runA]);
    expect(rejections(runA.turnId)).toBe(0);
    expect(rejections(turnT2)).toBe(1);
  });

  it('a head-gate admission recorded under a replaced CLI generation is not retired by STOP', async () => {
    const edge = deferredAdmission();
    const { h, item: runA, rejections } = await afterFinishedScheduledTurn(true, [edge.answer]);
    h.scope.pendingMessages.push(runA);
    const flushA = h.flush();
    await edge.asked;
    // A is awaiting its head-gate admission, still queue-owned with no in-flight slot.
    expect(h.scope.cliSubmissionInFlight).toBeNull();
    expect(h.scope.pendingMessages).toEqual([runA]);
    const generationBefore = h.scope.cliSpawnGeneration;
    // CLI replacement bumps the generation only: same backend, capture identity
    // not rotated, and the obsolete admission's item stays queued.
    h.scope.cliSpawnGeneration = generationBefore + 1;

    await stopCli(h.scope);
    // The dead CLI's admission is no longer a current STOP candidate: its item
    // is neither retired nor sent a rejection receipt.
    expect(h.scope.pendingMessages).toEqual([runA]);
    expect(rejections(runA.turnId)).toBe(0);

    edge.settle('allow');
    await flushA;
    expect(rejections(runA.turnId)).toBe(0);
  });
});

describe('STOP during adopt scheduled admission with a residual capture identity', () => {
  const residualTurn = 'schedule:feedbeef:12345678-1234-1234-1234-0000000000ff';
  const unrelatedTurn = 'schedule:feedbeef:12345678-1234-1234-1234-0000000000fe';

  function adoptHarness(
    decisions: Array<Admission | (() => Promise<Admission>)>,
    admittingItemQueued = false,
  ) {
    const h = workerSubmitHarness();
    const turnA = scheduledTurnId('123456789abc');
    const runA = {
      content: 'adopt A', turnId: turnA, queueAfterActiveTurn: true,
      scheduledRun: { taskId: 'a1b2c3d4', runId: 'adopt-a', turnId: turnA, trigger: 'scheduler' },
    };
    const runT2 = {
      content: 'adopt T2', turnId: unrelatedTurn, queueAfterActiveTurn: true,
      scheduledRun: { taskId: 'feedbeef', runId: 'adopt-t2', turnId: unrelatedTurn, trigger: 'scheduler' },
    };
    const timers: Array<() => void> = [];
    Object.assign(h.scope, {
      backend: { captureAmbiguousSubmissionFence: () => 1 },
      cliAdapter: { writeInput: vi.fn(async () => ({ submitted: true })) },
      lastInitConfig: { cliId: 'codex', adoptMode: true },
      activeTurnAuthority: new ActiveTurnAuthority(),
      currentBotmuxTurnId: residualTurn,
      currentBotmuxDispatchAttempt: undefined,
      pendingMessages: [],
      // The production adopt drain shifts A before calling writeAdoptMessage.
      // The queued variant also covers a directly driven queue-owned write.
      pendingAdoptMessages: admittingItemQueued ? [runA, runT2] : [runT2],
      rememberTurnLinkRefMode: vi.fn(),
      captureAdoptWriteFence: () => ({ backend: h.scope.backend }),
      adoptWriteFenceIsCurrent: () => true,
      isStructuredBridgeAdoptInputCli: () => true,
      adoptComposerConflict: () => undefined,
      codexBridgeFallbackActive: () => false,
      requestScheduledInputAdmission: vi.fn(async () => {
        const decision = decisions.shift() ?? 'allow';
        return typeof decision === 'function' ? decision() : decision;
      }),
      setTimeout: (callback: () => void) => { timers.push(callback); return { unref: () => {} }; },
      clearTimeout: vi.fn(),
    });
    const write = loadWorkerFunction<(...args: any[]) => Promise<string>>('writeAdoptMessage', h.scope);
    const beginWrite = () => write(
      runA.content, runA.turnId, undefined, undefined, undefined, undefined, undefined, undefined,
      true, runA.scheduledRun, runA,
    );
    const rejections = (turnId: string) => h.scope.send.mock.calls
      .filter(([message]: [any]) => message.type === 'turn_input_rejected' && message.turnId === turnId).length;
    return { h, runA, runT2, timers, beginWrite, rejections };
  }

  it.each([
    ['dequeued by the production adopt drain', false],
    ['still queue-owned by a direct caller', true],
  ] as const)('first admission (%s): STOP rejects A exactly once and preserves T2', async (_mode, queued) => {
    const edge = deferredAdmission();
    const { h, runA, runT2, beginWrite, rejections } = adoptHarness([edge.answer], queued);
    const writing = beginWrite();
    await edge.asked;
    expect(h.scope.activeTurnAuthority.snapshot()).toBeUndefined();
    expect(h.scope.currentBotmuxTurnId).toBe(residualTurn);

    await stopCli(h.scope);
    expect(h.scope.pendingAdoptMessages).toEqual([runT2]);
    // A dequeued writer settles through its ordinary reject continuation; a
    // queue-owned writer was already settled by STOP above.
    expect(rejections(runA.turnId)).toBe(queued ? 1 : 0);
    expect(rejections(runT2.turnId)).toBe(0);

    edge.settle('allow');
    expect(await writing).toBe('admission-rejected');
    expect(h.scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    expect(rejections(runA.turnId)).toBe(1);
    expect(rejections(runT2.turnId)).toBe(0);
    expect(h.scope.pendingAdoptMessages).toEqual([runT2]);
  });

  it('write-edge admission: STOP rejects the dequeued adopt writer once and preserves T2', async () => {
    const edge = deferredAdmission();
    const { h, runA, runT2, beginWrite, rejections } = adoptHarness(['allow', edge.answer]);
    const writing = beginWrite();
    await edge.asked;
    expect(h.scope.activeTurnAuthority.snapshot()).toBeUndefined();
    expect(h.scope.cliAdapter.writeInput).not.toHaveBeenCalled();

    await stopCli(h.scope);
    expect(h.scope.pendingAdoptMessages).toEqual([runT2]);
    expect(rejections(runA.turnId)).toBe(0);

    edge.settle('allow');
    expect(await writing).toBe('admission-rejected');
    expect(h.scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    expect(rejections(runA.turnId)).toBe(1);
    expect(rejections(runT2.turnId)).toBe(0);
  });

  it.each(['first', 'write-edge'] as const)('%s admission: CLI replacement after STOP cannot requeue A on a late allow', async layer => {
    const edge = deferredAdmission();
    const { h, runA, runT2, beginWrite, rejections } = adoptHarness(
      layer === 'first' ? [edge.answer] : ['allow', edge.answer],
    );
    const writing = beginWrite();
    await edge.asked;
    await stopCli(h.scope);
    // The response now arrives behind an obsolete adopt fence. STOP remains
    // terminal instead of becoming stale-before-write and requeueing A.
    h.scope.adoptWriteFenceIsCurrent = () => false;
    edge.settle('allow');

    expect(await writing).toBe('admission-rejected');
    expect(h.scope.pendingAdoptMessages).toEqual([runT2]);
    expect(h.scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    expect(rejections(runA.turnId)).toBe(1);
    expect(rejections(runT2.turnId)).toBe(0);
  });

  it.each(['first', 'write-edge'] as const)('%s admission: a successful TUI write preserves A and makes its late allow retain', async layer => {
    const edge = deferredAdmission();
    const { h, runA, runT2, beginWrite, rejections } = adoptHarness(
      layer === 'first' ? [edge.answer] : ['allow', edge.answer],
    );
    const writing = beginWrite();
    await edge.asked;
    const handleTuiTextInput = armTuiTextInput(h.scope, { submitted: true });
    expect(await handleTuiTextInput([], 'operator answer')).toBe(true);

    await stopCli(h.scope);
    expect(h.scope.pendingAdoptMessages).toEqual([runT2]);
    expect(rejections(runA.turnId)).toBe(0);
    expect(rejections(runT2.turnId)).toBe(0);

    edge.settle('allow');
    expect(await writing).toBe('stale-before-write');
    expect(h.scope.cliAdapter.writeInput.mock.calls.map(([, message]: [unknown, string]) => message))
      .not.toContain(runA.content);
    expect(rejections(runA.turnId)).toBe(0);
    expect(rejections(runT2.turnId)).toBe(0);
  });

  it.each([
    ['first', 'success'],
    ['first', 'ambiguous'],
    ['first', 'untouched'],
    ['write-edge', 'success'],
    ['write-edge', 'ambiguous'],
    ['write-edge', 'untouched'],
  ] as const)('%s admission + early late allow: provisional STOP waits for TUI %s', async (layer, outcome) => {
    const edge = deferredAdmission();
    const { h, runA, runT2, beginWrite, rejections } = adoptHarness(
      layer === 'first' ? [edge.answer] : ['allow', edge.answer],
    );
    const writing = beginWrite();
    await edge.asked;

    armTuiTextInput(h.scope, undefined);
    let releaseTui!: (result: any) => void;
    let markTuiWrite!: () => void;
    const tuiWrite = new Promise<any>(resolve => { releaseTui = resolve; });
    const tuiStarted = new Promise<void>(resolve => { markTuiWrite = resolve; });
    h.scope.cliAdapter.writeInput = vi.fn(async () => {
      markTuiWrite();
      return tuiWrite;
    });
    const handleTuiTextInput = loadWorkerFunction<(keys: string[], text: string) => Promise<boolean>>(
      'handleTuiTextInput', h.scope,
    );
    const tuiDone = handleTuiTextInput([], 'operator answer');
    await tuiStarted;
    await stopCli(h.scope);

    // The late host answer cannot turn a provisional latch into rejection while
    // the literal write outcome is still unknown.
    edge.settle('allow');
    await Promise.resolve(); await Promise.resolve();
    expect(rejections(runA.turnId)).toBe(0);
    releaseTui(outcome === 'success' ? { submitted: true }
      : outcome === 'ambiguous' ? { submitted: false, failureReason: 'unconfirmed' }
      : { submitted: false, submissionDisposition: 'untouched', failureReason: 'zero bytes' });

    expect(await tuiDone).toBe(outcome === 'success');
    expect(await writing).toBe(outcome === 'untouched' ? 'admission-rejected' : 'stale-before-write');
    expect(h.scope.pendingAdoptMessages).toEqual([runT2]);
    expect(h.scope.cliAdapter.writeInput.mock.calls.map(([, message]: [unknown, string]) => message))
      .not.toContain(runA.content);
    expect(rejections(runA.turnId)).toBe(outcome === 'untouched' ? 1 : 0);
    expect(rejections(runT2.turnId)).toBe(0);
  });

  it('a retained adopt write between retries remains queued without diverting STOP to T2', async () => {
    const { h, runA, runT2, beginWrite, rejections } = adoptHarness(['retain']);
    expect(await beginWrite()).toBe('stale-before-write');
    // runAdoptMessageForCapturedGeneration requeues this exact object after retain.
    h.scope.pendingAdoptMessages.unshift(runA);
    expect(h.scope.scheduledAdmissionRetry?.item).toBe(runA);

    await stopCli(h.scope);
    expect(h.scope.pendingAdoptMessages).toEqual([runA, runT2]);
    expect(h.scope.scheduledAdmissionRetry?.item).toBe(runA);
    expect(rejections(runA.turnId)).toBe(0);
    expect(rejections(runT2.turnId)).toBe(0);
  });
});
