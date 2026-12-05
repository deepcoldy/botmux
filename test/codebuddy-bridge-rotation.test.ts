import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import { drainCodebuddyTranscript } from '../src/services/codebuddy-transcript.js';
import { scaleMs } from '../src/utils/timing.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const OLD = '6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f';
const NEW = '1a2b3c4d-0000-4000-8000-000000000011';

function lines(...records: object[]): string {
  return records.map(record => `${JSON.stringify(record)}\n`).join('');
}
function user(text: string, timestamp: number) {
  return { type: 'message', role: 'user', content: [{ type: 'input_text', text }], timestamp };
}
function assistant(text: string, timestamp: number) {
  return { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }], timestamp };
}
function metrics(timestamp: number) {
  return { type: 'turn-metrics', durationMs: 1, tokenDelta: 1, timestamp };
}

describe('CodeBuddy native session rotation in the worker', () => {
  let root: string;
  let oldPath: string;
  let newPath: string;
  let activeId: string;
  let queue: CodexBridgeQueue;
  let emitted: Array<{ turnId: string; text: string | undefined }>;
  let persist: ReturnType<typeof vi.fn>;
  let scope: Record<string, any>;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'codebuddy-worker-rotation-'));
    oldPath = join(root, `${OLD}.jsonl`);
    newPath = join(root, `${NEW}.jsonl`);
    activeId = OLD;
    queue = new CodexBridgeQueue(() => Date.now());
    emitted = [];
    persist = vi.fn();
    scope = {
      lastInitConfig: { cliId: 'codebuddy', cliSessionId: OLD, workingDir: root, adoptMode: false },
      basename,
      scaleMs,
      codebuddyPersistencePending: undefined,
      backend: { cliPid: 4242 },
      cliAdapter: {
        resolveActiveSessionId: vi.fn(() => activeId),
      },
      adapterInputHandle: (backend: unknown) => backend,
      codexBridgeRolloutPath: oldPath,
      codexBridgeOffset: 0,
      codexBridgePendingTail: '',
      codexBridgeBaselineDone: true,
      codexBridgeWatcher: null,
      codexBridgePendingSessionId: undefined,
      codexBridgeUnprovenSession: undefined,
      structuredBridgeDriverState: undefined,
      structuredBridgeRecoveryAttempted: false,
      codexBridgeQueue: queue,
      structuredBridgeIs: (id: string) => id === 'codebuddy',
      codexBridgeFallbackActive: () => true,
      nativeSessionForkPending: () => false,
      resolveFileBridgePath: (_cliId: string, opts: { sessionId?: string }) =>
        opts.sessionId === OLD ? oldPath : opts.sessionId === NEW ? newPath : undefined,
      bridgeSpecFor: () => undefined,
      structuredBridgeIngestPath: (path: string, offset: number) => {
        const result = drainCodebuddyTranscript(path, offset, scope.structuredBridgeDriverState);
        scope.structuredBridgeDriverState = result.state;
        return result;
      },
      rpcTranscriptIngestBlockedByAwaitingActivation: () => false,
      rpcTurnsAwaitingActivation: new Map(),
      codexSubagentLimitTracker: { clear() {}, observe() {}, poll: () => [] },
      codexServiceTierTracker: { bind() {}, observe() {} },
      OrcaBackend: class {},
      fsWatch: () => ({ close() {} }),
      codexBridgeStartTimer: vi.fn(),
      checkpointStructuredBridgeRecovery: vi.fn(),
      observeStructuredBackgroundTasks: vi.fn(),
      noteSpawnArgvTurnStartTranscriptEvidence: vi.fn(),
      pruneExpiredStructuredHeadsAndEmit: vi.fn(),
      idleDetector: { fireIdle: vi.fn() },
      persistCliSessionId: persist,
      emitReadyCodexTurns: vi.fn(() => {
        for (const turn of queue.drainEmittable()) emitted.push({ turnId: turn.turnId, text: turn.finalText });
      }),
      log: vi.fn(),
    };
    for (const name of [
      'codexBridgeAttach', 'codexBridgeDetachFile', 'codexBridgeIngest',
      'codexBridgeNotifyCliSessionId', 'maybeFollowCodebuddySessionRotation',
      'reconcileCodebuddyNativeResetAfterRawCommand',
    ]) scope[name] = loadWorkerFunction(name, scope);
    persist.mockImplementation((id: string) => { scope.lastInitConfig.cliSessionId = id; });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('drains the retired final, rebinds, persists the new id, and releases the new final', () => {
    const t = Date.now();
    writeFileSync(oldPath, lines(
      user('before clear', t), assistant('old answer', t + 1), metrics(t + 2),
    ));
    queue.mark('old-turn', 'before clear', t);
    queue.mark('new-turn', 'after clear', t + 10);
    writeFileSync(newPath, lines(
      user('after clear', t + 20), assistant('new answer', t + 21), metrics(t + 22),
    ));
    activeId = NEW;

    scope.maybeFollowCodebuddySessionRotation();
    expect(scope.codexBridgeRolloutPath).toBe(newPath);
    expect(emitted).toEqual([{ turnId: 'old-turn', text: 'old answer' }]);
    expect(persist).toHaveBeenCalledExactlyOnceWith(NEW);

    scope.codexBridgeIngest();
    scope.emitReadyCodexTurns();
    expect(emitted).toEqual([
      { turnId: 'old-turn', text: 'old answer' },
      { turnId: 'new-turn', text: 'new answer' },
    ]);
  });

  it('reconciles and publishes before raw reset delivery returns when proof is already visible', async () => {
    writeFileSync(oldPath, '');
    writeFileSync(newPath, '');
    activeId = NEW;
    await scope.reconcileCodebuddyNativeResetAfterRawCommand('/clear', OLD, scope.backend);
    expect(scope.codexBridgeRolloutPath).toBe(newPath);
    expect(persist).toHaveBeenCalledExactlyOnceWith(NEW);
    expect(scope.lastInitConfig.cliSessionId).toBe(NEW);
  });

  it('drains an old final appended between the first drain and emit before detaching', () => {
    const t = Date.now();
    writeFileSync(oldPath, lines(user('before clear', t)));
    writeFileSync(newPath, '');
    queue.mark('old-turn', 'before clear', t);
    activeId = NEW;
    const emit = scope.emitReadyCodexTurns;
    let first = true;
    scope.emitReadyCodexTurns = vi.fn(() => {
      if (first) {
        first = false;
        appendFileSync(oldPath, lines(assistant('late old answer', t + 1), metrics(t + 2)));
      }
      emit();
    });

    scope.maybeFollowCodebuddySessionRotation();
    expect(emitted).toEqual([{ turnId: 'old-turn', text: 'late old answer' }]);
    expect(scope.codexBridgeRolloutPath).toBe(newPath);
    expect(persist).toHaveBeenCalledExactlyOnceWith(NEW);
  });

  it('retains the old cursor while any started old owner still lacks a terminal', () => {
    const t = Date.now();
    writeFileSync(oldPath, lines(user('before clear', t)));
    writeFileSync(newPath, '');
    queue.mark('old-turn', 'before clear', t);
    activeId = NEW;

    scope.maybeFollowCodebuddySessionRotation();
    expect(scope.codexBridgeRolloutPath).toBe(oldPath);
    expect(queue.peek()).toHaveLength(1);
    expect(queue.peek()[0]).toMatchObject({ turnId: 'old-turn', started: true });
    expect(queue.peek()[0]?.finalText).toBeUndefined();
    expect(persist).not.toHaveBeenCalled();
  });

  it('keeps the retired source retryable when its pre-rotation drain fails', () => {
    writeFileSync(oldPath, '');
    writeFileSync(newPath, '');
    activeId = NEW;
    scope.codexBridgeIngest = vi.fn(() => { throw new Error('injected drain failure'); });
    scope.maybeFollowCodebuddySessionRotation();
    expect(scope.codexBridgeRolloutPath).toBe(oldPath);
    expect(persist).not.toHaveBeenCalled();
    expect(scope.codebuddyPersistencePending).toBeUndefined();
  });

  it('retries native-id publication after attach even though the bound filename no longer changes', () => {
    writeFileSync(oldPath, '');
    writeFileSync(newPath, '');
    activeId = NEW;
    persist.mockImplementationOnce(() => { throw new Error('injected IPC failure'); });

    scope.maybeFollowCodebuddySessionRotation();
    expect(scope.codexBridgeRolloutPath).toBe(newPath);
    expect(persist).toHaveBeenCalledTimes(1);
    expect(scope.codebuddyPersistencePending).toBe(NEW);

    scope.maybeFollowCodebuddySessionRotation();
    expect(persist).toHaveBeenCalledTimes(2);
    expect(scope.codebuddyPersistencePending).toBeUndefined();
    expect(scope.lastInitConfig.cliSessionId).toBe(NEW);
  });

  it('keeps the old binding and does not persist when the reported id lacks adapter ownership', () => {
    writeFileSync(oldPath, '');
    writeFileSync(newPath, '');
    activeId = 'unrelated-session';
    scope.codexBridgeNotifyCliSessionId(NEW);
    expect(scope.codexBridgeRolloutPath).toBe(oldPath);
    expect(persist).not.toHaveBeenCalled();
    expect(emitted).toEqual([]);
  });

  it('keeps the old binding and does not persist when target path resolution is ambiguous', () => {
    writeFileSync(oldPath, '');
    scope.resolveFileBridgePath = () => undefined;
    activeId = NEW;
    scope.maybeFollowCodebuddySessionRotation();
    expect(scope.codexBridgeRolloutPath).toBe(oldPath);
    expect(persist).not.toHaveBeenCalled();
    expect(emitted).toEqual([]);
  });
});

describe('CodeBuddy raw native reset notification', () => {
  it.each(['/clear', '/new'])('attaches unique reset proof before the backend writes %s', async command => {
    const prepareRawCommand = vi.fn((text: string) => `${text} botmux-reset-test`);
    const reconcile = vi.fn(async () => {});
    const sentContent: string[] = [];
    let currentId = OLD;
    const scope: Record<string, any> = {
      lastInitConfig: { cliId: 'codebuddy', adoptMode: false },
      structuredBridgeIs: (id: string) => id === 'codebuddy',
      adapterInputHandle: (backend: unknown) => backend,
      cliAdapter: { prepareRawCommand, resolveActiveSessionId: () => currentId },
      reconcileCodebuddyNativeResetAfterRawCommand: reconcile,
      cliSpawnGeneration: 1,
      rawInputWriteGeneration: 0,
      renderer: null,
      usageLimitTracker: { beginTurn() {} },
      tmuxScrolledHalfPages: 0,
      currentBotmuxTurnId: undefined,
      traexAutoModelController: null,
      setCaptureIdentity: vi.fn(),
      activeTurnAuthority: { inheritOrStartControl: () => true },
      markTurnExecutionStart: vi.fn(),
      stampMojoTurnMark: vi.fn(),
      writeCliPidMarker: vi.fn(),
      publishSandboxRelayCapability: vi.fn(),
      claudeSwitchKindForCommand: () => undefined,
      claudeBtwQuestion: () => undefined,
      applyMojoLivePatch: vi.fn(),
      sendRawCommandLineWithRecoveryFence: async (
        _backend: unknown, content: string, beforeWrite: () => void,
      ) => { sentContent.push(content); currentId = NEW; beforeWrite(); },
      finalizeRawCommandDelivery: ({ accepted, onAccepted }: { accepted: boolean; onAccepted: () => void }) => {
        onAccepted();
        return accepted;
      },
      revokePromptReadiness: vi.fn(),
      idleDetector: { reset: vi.fn() },
      log: vi.fn(),
    };
    const writeRawInput = loadWorkerFunction<(backend: unknown) => Promise<boolean>>('writeRawInput', scope);
    const msg = { content: command, turnId: 'raw-reset' };
    // The extracted callback closes over the same msg object used by production.
    scope.msg = msg;
    await expect(writeRawInput({})).resolves.toBe(true);
    expect(prepareRawCommand).toHaveBeenCalledExactlyOnceWith(command);
    expect(sentContent).toEqual([`${command} botmux-reset-test`]);
    expect(reconcile).toHaveBeenCalledExactlyOnceWith(command, OLD, expect.anything());
  });
});
