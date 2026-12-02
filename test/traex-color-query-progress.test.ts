import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { isTerminalColorQueryOnly } from '../src/core/terminal-color-query.js';
import { ProgramStatusFramingStream } from '../src/utils/program-status-parser.js';
import { classifyStuckPage, StuckDetector } from '../src/utils/stuck-detector.js';
import { createUsageLimitTracker } from '../src/utils/usage-limit-tracker.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

afterEach(() => vi.useRealTimers());

it.each([
  { cli: 'traex', chunk: '\x1b]11;?\x07', blocked: true },
  { cli: 'traex', chunk: '\x1b]11;?\x07tool is still running', blocked: false },
  { cli: 'traex', chunk: '\x1b]11;?', blocked: false },
  { cli: 'codex', chunk: '\x1b]11;?\x07', blocked: false },
])('separates live terminal bytes from progress on $cli (blocked=$blocked)', ({ cli, chunk, blocked }) => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-02T10:00:00Z'));
  const send = vi.fn();
  const noop = () => {};
  const scope = {
    lastInitConfig: { cliId: cli }, isTerminalColorQueryOnly,
    splitCodexAppControl: (value: string) => value,
    lastPtyActivityAtMs: 0, lastPtyProgressAtMs: 0, backendScreenRevision: 0,
    maybeReportDeferredTopicMaterialization: noop, maybeCaptureKiroSessionId: noop, maybeReportPiInstallChange: noop,
    captureWorkflowTranscript: noop, observeAntigravityWorkingData: noop, spawnArgvNeedsWorkingSeed: false,
    renderer: null, refreshHookReviewInputHold: noop, isTmuxMode: true, isPipeMode: false,
    handleVisibleStartupInteraction: () => true,
    config: { stuckDetector: { enabled: true, timeoutMs: 16_000 } }, stopStuckDetector: noop, stuckDetector: null as StuckDetector | null,
    // Merged master (#4059) makes startStuckDetector pass a matchSnapshot
    // closure that calls the imported classifyStuckPage; the worker-function
    // harness resolves free identifiers from this scope, so inject the real one.
    classifyStuckPage,
    StuckDetector, adapterRendersCodexFamilyStuckPages: () => true, backendScreenEvidenceIsAuthoritativeForMutation: () => true,
    isPromptReady: false, tuiPromptBlocking: false, USAGE_LIMIT_OUTPUT_ACTIVE_WINDOW_MS: 15_000,
    lastAnalyzerSnapshot: readFileSync('test/fixtures/stuck-pages/traex-0.213.1-hooks-startup-menu.txt', 'utf8'),
    log: noop, send, stuckDetectorWarning: (ms: number, match: string) => ({ type: 'stuck_warning', match }),
  };
  const onChunk = loadWorkerFunction<(data: string) => void>('handlePtyDataChunk', scope);
  const isOutputActive = loadWorkerFunction<() => boolean>('isOutputActivelyProgressing', scope);
  const limits = createUsageLimitTracker({ isRateKindSuppressed: () => false, isOutputActive });
  loadWorkerFunction('startStuckDetector', scope)();
  try {
    onChunk('initial screen');
    scope.stuckDetector!.arm();
    for (let second = 0; second < 16; second++) {
      onChunk(chunk);
      vi.advanceTimersByTime(1000);
    }
    expect(Date.now() - scope.lastPtyActivityAtMs).toBe(1000);
    // Hard assertion (not expect.soft): the bun-test leg resolves `vitest`
    // test exports to Bun's compat expect, which has no `.soft`; this check
    // must run identically under both engines.
    expect(send.mock.calls).toHaveLength(blocked ? 1 : 0);
    expect(limits.classify("You've hit your usage limit. Try again at 10:36 PM.", 'working').status)
      .toBe(blocked ? 'limited' : 'working');
  } finally { scope.stuckDetector?.dispose(); }
});

it('keeps status frames and full screen replacements active after the screen went quiet', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-02T10:00:00Z'));
  const scope = {
    lastPtyActivityAtMs: 0, lastPtyProgressAtMs: 0, USAGE_LIMIT_OUTPUT_ACTIVE_WINDOW_MS: 15_000,
    programStatusStream: new ProgramStatusFramingStream(), lastInitConfig: { cliId: 'traex', adoptMode: true },
    backend: { write: vi.fn() }, log: vi.fn(), traexQuestionBlockReported: () => false,
    backendScreenRevision: 0, isWorkflowWorker: () => false, refreshHookReviewInputHold: vi.fn(),
    maybeReportDeferredTopicMaterialization: vi.fn(), maybeCaptureKiroSessionId: vi.fn(), maybeReportPiInstallChange: vi.fn(),
  };
  const active = loadWorkerFunction<() => boolean>('isOutputActivelyProgressing', scope);
  const onData = loadWorkerFunction<(data: string) => void>('onPtyData', scope);
  const onResync = loadWorkerFunction<(screen: string) => Promise<void>>('onBackendScreenResync', scope);
  for (const frame of ['\x1b]7501;?\x07', '\x1b]7501;state=idle\x07']) {
    vi.advanceTimersByTime(16_000);
    expect(active()).toBe(false);
    onData(frame);
    expect(active()).toBe(true);
  }
  expect(scope.backend.write).toHaveBeenCalledWith('\x1b]7501;?\x1b\\');
  vi.advanceTimersByTime(16_000);
  expect(active()).toBe(false);
  await onResync('fresh screen after reconnect');
  expect(active()).toBe(true);
});
