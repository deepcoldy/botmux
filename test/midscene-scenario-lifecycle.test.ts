import { afterEach, describe, expect, it, vi } from 'vitest';
import { runWithScenarioLifecycle, runScenarioStage, registerScenarioResource, scenarioSignal } from './e2e-browser/scenario-lifecycle.js';
import { runWithReportScope, attachAgentToReportScope } from './e2e-browser/report-scope.js';

afterEach(() => vi.useRealTimers());
const pending = () => new Promise<void>(() => {});

describe('Feishu scenario cancellation', () => {
  it('closes attempt resources before rejecting a runner abort and leaves another lane alone', async () => {
    const parent = new AbortController();
    const other = new AbortController();
    const close = vi.fn(async () => {});
    const otherClose = vi.fn(async () => {});
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    const first = runWithScenarioLifecycle(parent.signal, async () => {
      registerScenarioResource(close); started(); await pending();
    });
    const second = runWithScenarioLifecycle(other.signal, async () => {
      registerScenarioResource(otherClose); await pending();
    });
    const firstResult = first.catch(error => error);
    const secondResult = second.catch(error => error);
    await ready;
    parent.abort(new Error('case cancelled'));
    expect(await firstResult).toMatchObject({ message: 'case cancelled' });
    expect(close).toHaveBeenCalledOnce();
    expect(otherClose).not.toHaveBeenCalled();
    other.abort(new Error('other cancelled'));
    expect(await secondResult).toMatchObject({ message: 'other cancelled' });
    expect(otherClose).toHaveBeenCalledOnce();
  });

  it('honors a migrated stage deadline and does not enter the next stage', async () => {
    vi.useFakeTimers();
    const close = vi.fn(async () => {});
    const next = vi.fn();
    let enteredStage!: () => void;
    const stageReady = new Promise<void>(resolve => { enteredStage = resolve; });
    const task = runWithScenarioLifecycle(undefined, async () => {
      registerScenarioResource(close);
      await runScenarioStage('small case', 20, async () => { enteredStage(); await pending(); });
      next();
    });
    const result = task.catch(error => error);
    // Bun advances its fake clock before draining queued promise callbacks.
    // Wait until the actual stage has armed its deadline in both runtimes.
    await stageReady;
    await vi.advanceTimersByTimeAsync(20);
    expect(await result).toMatchObject({ message: 'small case timed out after 20ms' });
    expect(close).toHaveBeenCalledOnce();
    expect(next).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps a passing body green when a registered release is slow but settles inside the cleanup budget', async () => {
    vi.useFakeTimers();
    // Longer than the old 30s outer cap, but each serial stage is bounded and
    // the composite cleanup budget must admit slow-but-progressing teardown.
    let armed!: () => void;
    const timerArmed = new Promise<void>(resolve => { armed = resolve; });
    const release = vi.fn(() => {
      armed();
      return new Promise<void>(resolve => { setTimeout(resolve, 60_000); });
    });
    const task = runWithScenarioLifecycle(undefined, async () => {
      registerScenarioResource(release);
    });
    await timerArmed;
    await vi.advanceTimersByTimeAsync(60_001);
    await expect(task).resolves.toBeUndefined();
    expect(release).toHaveBeenCalledOnce();
  });

  it('closes a resource that finishes acquisition after its attempt was aborted', async () => {
    let finishLaunch!: () => void;
    const launch = new Promise<void>(resolve => { finishLaunch = resolve; });
    const close = vi.fn(async () => {});
    const parent = new AbortController();
    const task = runWithScenarioLifecycle(parent.signal, async () => {
      await launch;
      registerScenarioResource(close);
      scenarioSignal()?.throwIfAborted();
    });
    const result = task.catch(error => error);
    await Promise.resolve(); parent.abort(new Error('expired'));
    expect(await result).toMatchObject({ message: 'expired' });
    finishLaunch();
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
  });

  it('retains a successful phase session but closes all resources on a failed phase', async () => {
    const retained = vi.fn(async () => {});
    await runWithScenarioLifecycle(undefined, async () => { registerScenarioResource(retained); }, true);
    expect(retained).not.toHaveBeenCalled();
    const close = vi.fn(async () => {});
    const brokenClose = vi.fn(async () => { throw new Error('browser disconnected'); });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(runWithScenarioLifecycle(undefined, async () => {
        registerScenarioResource(brokenClose); registerScenarioResource(close);
        throw new Error('original failure');
      }, true)).rejects.toThrow('original failure');
      expect(brokenClose).toHaveBeenCalledOnce(); expect(close).toHaveBeenCalledOnce();
    } finally { log.mockRestore(); }
  });

  it('does not report a passing case when its resource cleanup fails', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(runWithScenarioLifecycle(undefined, async () => {
        registerScenarioResource(async () => { throw new Error('could not close browser'); });
      })).rejects.toThrow('Scenario resource cleanup failed');
    } finally { log.mockRestore(); }
  });

  it('ignores late report callbacks after a step ended while retaining its report source', async () => {
    const addTrace = vi.fn(); let teardown!: () => Promise<unknown>;
    let dump!: (dump: string, execution?: { id?: string }) => void;
    const agent = {
      addDumpUpdateListener: (listener: typeof dump) => { dump = listener; return vi.fn(); },
      flushReport: async () => undefined,
      _createReportSource: async () => ({ report: 'existing evidence' }),
      destroy: async () => {},
    };
    await runWithReportScope({ case: { runId: 'case' }, report: { addTrace },
      onTeardown: fn => { teardown = fn as typeof teardown; } }, async () => {
      attachAgentToReportScope(agent as any); dump('', { id: 'live' });
    });
    dump('', { id: 'too late' });
    expect(addTrace).toHaveBeenCalledTimes(1);
    expect(await teardown()).toMatchObject({ reportSources: [{ report: 'existing evidence' }] });
  });
});
