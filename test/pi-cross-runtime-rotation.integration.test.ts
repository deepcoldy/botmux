import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import { decidePiSessionRotation, readPiSessionStateFile, resetPiPendingTurnState } from '../src/services/pi-transcript.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { resolveNodeExecutable } from './helpers/ts-runner.js';

const SID_A = '11111111-1111-4111-8111-111111111111';
const SID_B = '22222222-2222-4222-8222-222222222222';
const nodeBin = resolveNodeExecutable();
let root: string | undefined;
afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }); root = undefined; });

describe('Pi rotation across a Bun worker and Node-hosted Pi', () => {
  it.skipIf(!nodeBin)('preserves an incoming mark received after a Node-written session_start', () => {
    root = mkdtempSync(join(tmpdir(), 'botmux-pi-cross-runtime-'));
    const stateFile = join(root, 'pi-active-session.json');
    const oldPath = join(root, `2026-12-15T00-00-00-000Z_${SID_A}.jsonl`);
    writeFileSync(oldPath, '');
    const queue = new CodexBridgeQueue();
    const terminals: string[] = [];
    const scope: Record<string, unknown> = {
      codexBridgeQueue: queue,
      codexBridgeFallbackActive: () => true,
      structuredBridgeIs: (id: string) => id === 'pi',
      structuredTurnsWithSubmitNotice: new Set(),
      structuredBridgeRecoveryCursorAtMark: () => undefined,
      cliHeldInputWriteGenerations: new Map(),
      checkpointCodexAdoptRecovery: vi.fn(),
      checkpointStructuredBridgeRecovery: vi.fn(),
      lastInitConfig: { cliId: 'pi', cliSessionId: SID_A, workingDir: root },
      lastSpawnEffectiveAdapterSessionId: SID_A,
      lastSpawnEffectiveResume: false,
      lastSpawnPersistentReattach: false,
      piSpawnStartedAtMs: 0,
      codexBridgeRolloutPath: oldPath,
      codexBridgePendingSessionId: undefined,
      piPendingSessionFile: undefined,
      piPendingSessionAttachMode: undefined,
      piPendingSessionOffset: undefined,
      piSessionPersistencePending: undefined,
      piTurnMarkWallTimeMs: new WeakMap(),
      piTurnMarkTimeMs: new WeakMap(),
      piBridgeSessionDir: undefined,
      piSessionStateScratchMappings: undefined,
      decidePiSessionRotation,
      readPiSessionStateFile,
      statSync,
      resolveFileBridgePath: () => undefined,
      codexBridgeIngest: vi.fn(),
      emitReadyCodexTurns: vi.fn(),
      dropStructuredPendingTurn: (turnId: string, attempt?: number, allowStarted?: boolean) => queue.dropPendingTurn(turnId, attempt, allowStarted),
      emitTurnTerminal: (turnId: string) => terminals.push(turnId),
      resetPiPendingTurnState,
      codexBridgeDetachFile: () => { scope.codexBridgeRolloutPath = undefined; },
      flushPiSessionPersistencePending: vi.fn(),
      redrivePiIdleAfterRotationRetirement: vi.fn(),
      codexBridgeStartTimer: vi.fn(),
      log: vi.fn(),
    };
    const mark = loadWorkerFunction<(
      text: string,
      turnId?: string,
      dispatchAttempt?: number,
      markTimeMs?: number,
    ) => string | undefined>('codexBridgeMarkPendingTurn', scope);
    // Prevent the mark helper from consuming the rotation yet; the explicit
    // follow below models the first poller that sees the new native state.
    scope.maybeFollowPiSessionRotation = vi.fn();
    mark('old-queued', 'old-queued', undefined, 100);
    scope.piSessionStateHostFile = stateFile;

    // Actual Node child: this is the Pi extension's process, NOT the Bun worker.
    const writer = spawnSync(nodeBin!, ['-e', `
      const fs = require('node:fs');
      const state = process.argv[1];
      const sid = process.argv[2];
      const tmp = state + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ sessionId: sid, reason: 'new', updatedAtMs: Date.now() }), { mode: 0o600 });
      fs.renameSync(tmp, state);
    `, stateFile, SID_B], { encoding: 'utf8' });
    expect(writer.status).toBe(0);

    // Bun-side receive after the native event, with its own wall clock. The
    // production Bun/Node hrtime epochs need not (and usually do not) agree.
    mark('incoming-after-new', 'incoming-after-new', undefined, 200);
    scope.retirePiBridgeTurnBeforeRotation = loadWorkerFunction('retirePiBridgeTurnBeforeRotation', scope);
    scope.maybeFollowPiSessionRotation = loadWorkerFunction('maybeFollowPiSessionRotation', scope);
    (scope.maybeFollowPiSessionRotation as Function)();

    expect(terminals).toEqual(['old-queued']);
    expect(queue.peek().map(turn => turn.turnId)).toEqual(['incoming-after-new']);
    expect(queue.peek()[0].started).toBe(false);
    expect(scope.codexBridgePendingSessionId).toBe(SID_B);
    resetPiPendingTurnState(oldPath);
  });
});
