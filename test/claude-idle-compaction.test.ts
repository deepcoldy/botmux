import { appendFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { beginIdleCompaction, onlyIdleCompactionSince } from '../src/services/claude-idle-compaction.js';
import { fingerprintPromptText } from '../src/services/prompt-context-store.js';
import { loadWorkerFunction, loadWorkerMessageHandler } from './helpers/worker-function-harness.js';

const auto = { type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto' } };
const idle = { type: 'system', subtype: 'informational', tag: 'compacted_while_away' };
const lines = (...records: unknown[]) => records.map(r => JSON.stringify(r) + '\n').join('');

describe('Claude idle compaction and direct submissions', () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'compaction-'));
    path = join(dir, 'session.jsonl');
    writeFileSync(path, lines(auto, idle));
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  it('requires a new automatic boundary and the native idle marker on this transcript', () => {
    const start = beginIdleCompaction(path, Date.now())!;
    expect(onlyIdleCompactionSince(start)).toBe(false);
    appendFileSync(path, lines(auto, { type: 'user', isCompactSummary: true }));
    expect(onlyIdleCompactionSince(start)).toBe(false);
    appendFileSync(path, lines(idle));
    expect(onlyIdleCompactionSince(start)).toBe(true);
    renameSync(path, path + '.old');
    writeFileSync(path, lines(auto, idle, auto, idle));
    expect(onlyIdleCompactionSince(start)).toBe(false);
  });

  it.each([
    ['manual', lines({ ...auto, compactMetadata: { trigger: 'manual' } }, idle)],
    ['stale', lines({ ...auto, timestamp: '2000-01-01T00:00:00Z' }, idle)],
    ['sidechain', lines(auto, { ...idle, isSidechain: true })],
    ['queued', lines(auto, { type: 'queue-operation', operation: 'enqueue' }, idle)],
    ['new request', lines(auto, idle, { type: 'api-request', querySource: 'repl_main_thread' })],
    ['partial write', lines(auto, idle) + '{"type":"user"'],
    ['malformed', lines(auto, idle) + 'invalid\n'],
  ])('keeps the worker held on %s evidence', (_kind, append) => {
    const start = beginIdleCompaction(path, Date.now())!;
    appendFileSync(path, append);
    expect(onlyIdleCompactionSince(start)).toBe(false);
  });

  function worker() {
    const fireIdle = vi.fn();
    const now = Date.now();
    const scope: Record<string, unknown> = {
      isPromptReady: true, backend: {}, idleDetector: { reset: vi.fn(), programStatusHeldBusy: () => false, fireIdle },
      log: vi.fn(), publishScreenStatus: vi.fn(), send: vi.fn(), writtenInputs: { takeSubmitted: () => undefined },
      backgroundAuthorityHold: { isBackgroundHeld: () => false }, backgroundTaskTracker: { pending: () => 0 },
      bridgeJsonlPath: path, bridgeQueue: { peek: () => [] }, pendingWebTerminalInput: () => false,
      claudeAttachSubmittedSince: () => false, isStartupComposerVerifiedReadyForProgramStatusFallback: () => true,
      onlyIdleCompactionSince, parseTestMsEnv: () => 1000,
      webTerminalInputGeneration: 0, rawInputWriteGeneration: 0, lastWrittenCliInputAtMs: 0,
      cliSpawnGeneration: 1, bridgeTranscriptGeneration: 1, promptReadinessRevision: 0,
      idleCompaction: {
        transcript: beginIdleCompaction(path, now), generation: 1, transcriptGeneration: 1,
        webInput: 0, rawInput: 0, writtenAt: 0, finishedAt: now,
      },
    };
    scope.recheckIdleCompactionSubmit = loadWorkerFunction('recheckIdleCompactionSubmit', scope);
    const handle = loadWorkerMessageHandler('prompt_submitted', scope);
    const submit = (extra = {}) => handle({
      type: 'prompt_submitted', at: Date.now(), fingerprint: fingerprintPromptText('prompt'), ...extra,
    });
    appendFileSync(path, lines(auto, idle));
    return { fireIdle, scope, submit };
  }

  it('rechecks one unmatched submission once without suppressing a real direct-submit event', async () => {
    const { scope, submit, fireIdle } = worker();
    await submit();
    expect(scope.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'direct_submit_started' }));
    expect(fireIdle).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2000);
    expect(fireIdle).toHaveBeenCalledTimes(1);
    scope.isPromptReady = true;
    await submit();
    vi.advanceTimersByTime(2000);
    expect(fireIdle).toHaveBeenCalledTimes(1);
  });

  it.each(['managed', 'keepalive', 'native wake', 'missing fingerprint'] as const)(
    'does not treat a %s submission as idle maintenance', async kind => {
      const { scope, submit, fireIdle } = worker();
      if (kind === 'managed') scope.writtenInputs = { takeSubmitted: () => 'om_owned' };
      if (kind === 'keepalive') scope.inFlightKeepaliveFingerprints = new Map([[fingerprintPromptText('prompt'), Date.now()]]);
      const check = vi.fn();
      scope.recheckIdleCompactionSubmit = check;
      await submit(kind === 'native wake' ? { nativeWake: { requestId: 'wake', taskIds: [] } }
        : kind === 'missing fingerprint' ? { fingerprint: undefined } : {});
      expect(check).not.toHaveBeenCalled();
      expect(fireIdle).not.toHaveBeenCalled();
      if (kind === 'managed') expect(scope.send).toHaveBeenCalledWith({ type: 'prompt_submitted_input', turnId: 'om_owned' });
      if (kind === 'native wake') expect(scope.send).toHaveBeenCalledWith(expect.objectContaining({
        type: 'prompt_submitted_processed', requestId: 'wake',
      }));
    },
  );

  it('retains an actual prompt typed into a native client even without worker input receipts', async () => {
    const { submit, fireIdle } = worker();
    await submit();
    appendFileSync(path, lines({ type: 'user', message: { role: 'user', content: 'prompt' } }));
    vi.advanceTimersByTime(2000);
    expect(fireIdle).not.toHaveBeenCalled();
  });

  it.each([
    ['new hook', {}],
    ['new backend', { backend: {} }],
    ['new generation', { cliSpawnGeneration: 2 }],
    ['new transcript', { bridgeTranscriptGeneration: 2 }],
    ['web input', { webTerminalInputGeneration: 1 }],
    ['raw input', { rawInputWriteGeneration: 1 }],
    ['busy OSC', { lastProgramStatusBusyAtMs: Number.MAX_SAFE_INTEGER }],
    ['pending turn', { bridgeQueue: { peek: () => [{}] } }],
    ['background work', { backgroundTaskTracker: { pending: () => 1 } }],
    ['draft or dialog', { isStartupComposerVerifiedReadyForProgramStatusFallback: () => false }],
  ] as const)('does not release a successor or occupied terminal on %s', async (kind, update) => {
    const { scope, submit, fireIdle } = worker();
    await submit();
    Object.assign(scope, update);
    if (kind === 'new hook') await submit();
    vi.advanceTimersByTime(2000);
    expect(fireIdle).not.toHaveBeenCalled();
  });
});
