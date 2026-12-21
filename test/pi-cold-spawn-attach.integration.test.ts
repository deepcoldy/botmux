import { appendFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import { baselineJsonlCursor } from '../src/services/jsonl-cursor.js';
import { decidePiSessionRotation, drainPiTranscript, readPiSessionStateFile, resetPiPendingTurnState } from '../src/services/pi-transcript.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const SID = '11111111-1111-4111-8111-111111111111';

describe('Pi cold spawn first attach', () => {
  it('delivers a same-text pending turn that completed before spawn attach without replaying history', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pr5408-cold-before-attach-'));
    const file = join(root, `2026-12-16T00-00-00-000Z_${SID}.jsonl`);
    const stateFile = join(root, 'pi-active-session.json');
    const now = Date.now();
    const line = (record: unknown) => JSON.stringify(record) + '\n';
    const history = [
      { type: 'session', version: 3, id: SID, cwd: root },
      { type: 'message', timestamp: new Date(now - 3000).toISOString(), message: { role: 'user', content: [{ type: 'text', text: 'repeat' }] } },
      { type: 'message', timestamp: new Date(now - 2000).toISOString(), message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'OLD ANSWER' }] } },
    ].map(line).join('');
    writeFileSync(file, history);

    try {
      // Real extension: capture the exact boundary before its declaration marker.
      process.env.BOTMUX_PI_SESSION_STATE_FILE = stateFile;
      const boundaryUrl = new URL('../src/adapters/cli/pi-turn-boundary-extension.mjs', import.meta.url);
      boundaryUrl.searchParams.set('probe', String(now));
      const boundary = await import(boundaryUrl.href);
      const handlers = new Map<string, Function>();
      const api = {
        on(name: string, fn: Function) { handlers.set(name, fn); },
        appendEntry(customType: string, data: unknown) {
          appendFileSync(file, line({ type: 'custom', customType, data, timestamp: new Date(now).toISOString() }));
        },
      };
      boundary.default(api);
      handlers.get('session_start')!({ type: 'session_start', reason: 'startup' }, {
        sessionManager: { getSessionId: () => SID, getSessionFile: () => file, getEntries: () => [] },
      });
      const observed = readPiSessionStateFile(stateFile)!;

      // The pending argv turn finishes BEFORE the worker's first attach.
      appendFileSync(file, line({ type: 'message', timestamp: new Date(now + 1).toISOString(), message: { role: 'user', content: [{ type: 'text', text: 'repeat' }] } }));
      appendFileSync(file, line({ type: 'message', timestamp: new Date(now + 2).toISOString(), message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'NEW ANSWER' }] } }));

      const queue = new CodexBridgeQueue(() => now + 3);
      const scope: Record<string, unknown> = {
        Date: { now: () => now + 3 },
        codexBridgeQueue: queue,
        structuredBridgeIs: (id: string) => id === 'pi',
        nativeSessionForkPending: () => false,
        restoreScheduledTaskAnchorsOnce: undefined,
        codexSubagentLimitTracker: { clear() {} },
        clearCodexCapacityMonitor: undefined,
        codexServiceTierTracker: { bind() {}, observe() {} },
        scanRestartInterruption: () => {},
        structuredBridgeJournalPath: () => undefined,
        codexAdoptJournalPath: () => undefined,
        baselineJsonlCursor,
        reconcileAntigravityDaemonStateAfterAttach: () => {},
        fsWatch: () => undefined,
        codexBridgeIngest: () => {},
        codexBridgeStartTimer: () => {},
        checkpointStructuredBridgeRecovery: () => {},
        existsSync,
        resetPiPendingTurnState,
        log: () => {},
        lastInitConfig: { cliId: 'pi', cliSessionId: SID, adoptMode: false, workingDir: root },
        lastSpawnEffectiveAdapterSessionId: SID,
        lastSpawnEffectiveResume: true,
        lastSpawnPersistentReattach: false,
        piSpawnStartedAtMs: 0,
        piSessionStateHostFile: stateFile,
        piSessionStateScratchMappings: undefined,
        piBridgeSessionDir: undefined,
        // attachStructuredBridgeAtSpawn resolves the native session dir through
        // bridgeNativeSessionDir; this pi harness pins piBridgeSessionDir to
        // undefined, so the stub preserves that exact value.
        bridgeNativeSessionDir: () => undefined,
        codexBridgeRolloutPath: undefined,
        codexBridgePendingSessionId: undefined,
        piPendingSessionFile: undefined,
        piPendingSessionAttachMode: undefined,
        piPendingSessionOffset: undefined,
        piSessionPersistencePending: undefined,
        decidePiSessionRotation,
        readPiSessionStateFile,
        resolveFileBridgePath: () => file,
        flushPiSessionPersistencePending: () => {},
        redrivePiIdleAfterRotationRetirement: () => {},
      };
      scope.codexBridgeAttach = loadWorkerFunction('codexBridgeAttach', scope);
      const spawnAttach = loadWorkerFunction('attachStructuredBridgeAtSpawn', scope);
      spawnAttach(
        { cliId: 'pi', workingDir: root },
        { sessionId: 'cli-or-adapter', baseline: 'resume-aware' },
        { resume: true, cliSessionId: SID, adapterSessionId: SID, fromOffset: observed.sessionFileOffset },
      );
      expect(scope.codexBridgeOffset).toBe(observed.sessionFileOffset);

      queue.mark('cold-pending', 'repeat', now + 3);
      scope.maybeFollowPiSessionRotation = loadWorkerFunction('maybeFollowPiSessionRotation', scope);
      (scope.maybeFollowPiSessionRotation as Function)();
      queue.ingest(drainPiTranscript(file, scope.codexBridgeOffset as number, now + 3).events);
      expect(queue.drainEmittable().map(turn => ({ turnId: turn.turnId, finalText: turn.finalText })))
        .toEqual([{ turnId: 'cold-pending', finalText: 'NEW ANSWER' }]);
    } finally {
      delete process.env.BOTMUX_PI_SESSION_STATE_FILE;
      resetPiPendingTurnState(file);
      rmSync(root, { recursive: true, force: true });
    }
  });
});
