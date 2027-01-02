// Must be the first import: this file mocks node:fs, so it runs inside the
// data-dir fence (same requirement as midscene-factory-teardown-budget.test.ts).
import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./e2e-browser/helpers.js', async (original) => ({
  ...(await original<typeof import('./e2e-browser/helpers.js')>()),
  openThreadForMessage: vi.fn(async () => {}),
  openNativeTopicForMessage: vi.fn(async () => {}),
  clickChatFilter: vi.fn(async () => true),
}));

import { openTopicWithNativeFallback } from './e2e-browser/topic-opening.js';
import { runScenarioStage, runWithScenarioLifecycle, scenarioSignal } from './e2e-browser/scenario-lifecycle.js';
import * as helperMocks from './e2e-browser/helpers.js';

const msg = 'e2e-codex-marker-1798717459397 请在最终回复中原样包含 CODEX_E2E_MARKER_x';
const recoverableListError = () => new Error(
  'openThreadForMessage: couldn\'t find topic entry containing "e2e-codex-marker-1798717459397" within 120000ms',
);

beforeEach(() => {
  vi.mocked(helperMocks.openThreadForMessage).mockReset().mockResolvedValue(undefined);
  vi.mocked(helperMocks.openNativeTopicForMessage).mockReset().mockResolvedValue(undefined);
  vi.mocked(helperMocks.clickChatFilter).mockReset().mockResolvedValue(true);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('openTopicWithNativeFallback routes and failure boundary', () => {
  it('returns the list route without native work after a successful list open', async () => {
    await expect(openTopicWithNativeFallback({} as any, {} as any, msg)).resolves.toBe('list');
    expect(helperMocks.openNativeTopicForMessage).not.toHaveBeenCalled();
  });

  it('returns the native route after an explicit topic-open list failure', async () => {
    vi.mocked(helperMocks.openThreadForMessage).mockRejectedValue(recoverableListError());

    await expect(openTopicWithNativeFallback({} as any, {} as any, msg)).resolves.toBe('native');
    expect(helperMocks.openNativeTopicForMessage).toHaveBeenCalledOnce();
  });

  it('restores the messages view before looking for the native root', async () => {
    vi.mocked(helperMocks.openThreadForMessage).mockRejectedValue(recoverableListError());
    const events: string[] = [];
    vi.mocked(helperMocks.clickChatFilter).mockImplementation(async () => {
      events.push('messages');
      return true;
    });
    vi.mocked(helperMocks.openNativeTopicForMessage).mockImplementation(async () => {
      events.push('native');
    });

    await expect(openTopicWithNativeFallback({} as any, {} as any, msg)).resolves.toBe('native');
    expect(events).toEqual(['messages', 'native']);
  });

  it('lets an injected native opener own its panel semantics', async () => {
    vi.mocked(helperMocks.openThreadForMessage).mockRejectedValue(recoverableListError());
    const openNative = vi.fn(async () => {});

    await expect(
      openTopicWithNativeFallback({} as any, {} as any, msg, { openNative }),
    ).resolves.toBe('native');
    expect(openNative).toHaveBeenCalledOnce();
    expect(helperMocks.openNativeTopicForMessage).not.toHaveBeenCalled();
  });

  it('keeps both failures when the native open also fails', async () => {
    const listError = recoverableListError();
    const nativeError = new Error('root toolbar missing');
    vi.mocked(helperMocks.openThreadForMessage).mockRejectedValue(listError);
    vi.mocked(helperMocks.openNativeTopicForMessage).mockRejectedValue(nativeError);

    const result = await openTopicWithNativeFallback({} as any, {} as any, msg)
      .then(() => null, (error: unknown) => error);
    expect(result).toBeInstanceOf(AggregateError);
    expect((result as AggregateError).errors).toEqual([listError, nativeError]);
  });

  it('rethrows an unexpected list failure without starting native work', async () => {
    const error = new Error('Midscene model service unavailable');
    vi.mocked(helperMocks.openThreadForMessage).mockRejectedValue(error);

    await expect(openTopicWithNativeFallback({} as any, {} as any, msg)).rejects.toBe(error);
    expect(helperMocks.openNativeTopicForMessage).not.toHaveBeenCalled();
  });

  it('rethrows navigation and closed-target failures without starting native work', async () => {
    const cases = [
      new helperMocks.MessengerNavigationError('Messenger login redirect', { contextDiscarded: true }),
      new Error('Target page, context or browser has been closed'),
    ];
    for (const error of cases) {
      vi.mocked(helperMocks.openThreadForMessage).mockRejectedValue(error);
      await expect(openTopicWithNativeFallback({} as any, {} as any, msg)).rejects.toBe(error);
    }
    expect(helperMocks.openNativeTopicForMessage).not.toHaveBeenCalled();
  });

  it('does not start native work after the scenario stage aborts', async () => {
    vi.useFakeTimers();
    const openFromList = () => new Promise<void>((_resolve, reject) => {
      const signal = scenarioSignal()!;
      signal.addEventListener('abort', () => reject(recoverableListError()), { once: true });
    });
    const openNative = vi.fn(async () => {});

    const outcome = runWithScenarioLifecycle(undefined, () =>
      runScenarioStage('topic-open-test', 1_000, () =>
        openTopicWithNativeFallback({} as any, {} as any, msg, { openFromList, openNative }),
      ),
    ).then(() => ({ ok: true as const }), (error: unknown) => ({ ok: false as const, error }));
    await vi.advanceTimersByTimeAsync(1_000);
    const result = await outcome;

    expect(result.ok).toBe(false);
    expect(openNative).not.toHaveBeenCalled();
  });

  it('does not start native work when abort lands during the filter restore', async () => {
    vi.mocked(helperMocks.openThreadForMessage).mockRejectedValue(recoverableListError());
    let resolveFilter: (value: boolean) => void = () => {};
    vi.mocked(helperMocks.clickChatFilter).mockImplementation(
      () => new Promise<boolean>((resolve) => { resolveFilter = resolve; }),
    );
    const openNative = vi.fn(async () => {});
    const outer = new AbortController();

    const outcome = runWithScenarioLifecycle(outer.signal, () =>
      openTopicWithNativeFallback({} as any, {} as any, msg, { openNative }),
    ).then(() => ({ ok: true as const }), (error: unknown) => ({ ok: false as const, error }));

    // Let the list failure reach the filter await.
    await new Promise((resolve) => setTimeout(resolve, 0));
    outer.abort(new Error('stage deadline'));
    // The filter step completes normally after abort.
    resolveFilter(true);
    // Flush the filter-resolve continuation before asserting side effects.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const result = await outcome;

    expect(result.ok).toBe(false);
    expect(openNative).not.toHaveBeenCalled();
  });

  it('continues to the native opener when the filter restore fails', async () => {
    vi.mocked(helperMocks.openThreadForMessage).mockRejectedValue(recoverableListError());
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(helperMocks.clickChatFilter).mockRejectedValue(new Error('mouse click failed'));
    const openNative = vi.fn(async () => {});

    await expect(
      openTopicWithNativeFallback({} as any, {} as any, msg, { openNative }),
    ).resolves.toBe('native');
    expect(openNative).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it('surfaces abort when the filter restore fails after the stage aborted', async () => {
    vi.mocked(helperMocks.openThreadForMessage).mockRejectedValue(recoverableListError());
    let rejectFilter: (error: Error) => void = () => {};
    vi.mocked(helperMocks.clickChatFilter).mockImplementation(
      () => new Promise<boolean>((_resolve, reject) => { rejectFilter = reject; }),
    );
    const openNative = vi.fn(async () => {});
    const outer = new AbortController();

    const outcome = runWithScenarioLifecycle(outer.signal, () =>
      openTopicWithNativeFallback({} as any, {} as any, msg, { openNative }),
    ).then(() => ({ ok: true as const }), (error: unknown) => ({ ok: false as const, error }));

    await new Promise((resolve) => setTimeout(resolve, 0));
    outer.abort(new Error('stage deadline'));
    rejectFilter(new Error('page closed'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const result = await outcome;

    expect(result.ok).toBe(false);
    expect(openNative).not.toHaveBeenCalled();
  });
});
