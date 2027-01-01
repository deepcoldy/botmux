import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import { checkpointCodexAdoptTurns, restoreCodexAdoptTurns } from '../src/services/codex-adopt-recovery.js';
import { planBridgeTurnRecovery, readBridgeTurnJournal, selectRestorableBridgeTurns } from '../src/services/bridge-turn-journal.js';
import { baselineJsonlCursor } from '../src/services/jsonl-cursor.js';
import { drainPiTranscript, resetPiPendingTurnState, type PiActiveSessionState } from '../src/services/pi-transcript.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const SID = '44444444-4444-4444-8444-444444444444';
let root: string;
let transcript: string;
let now: number;

function writeTranscript(records: unknown[]): void {
  writeFileSync(transcript, records.map(JSON.stringify).join('\n') + '\n');
}

function makeScope(observed: PiActiveSessionState, messages: any[], journalPath?: string) {
  const queue = new CodexBridgeQueue(() => now);
  const scope: Record<string, any> = {
    Date: { now: () => now },
    backend: null,
    OrcaBackend: class {},
    lastInitConfig: { cliId: 'pi', adoptMode: false },
    codexBridgeQueue: queue,
    structuredBridgeIs: (id: string) => id === 'pi',
    nativeSessionForkPending: () => false,
    codexSubagentLimitTracker: { clear() {}, observe() {} },
    clearCodexCapacityMonitor: undefined,
    codexServiceTierTracker: { bind() {}, observe() {} },
    structuredBridgeIngestPath: (path: string, offset: number) => drainPiTranscript(path, offset, now),
    baselineJsonlCursor,
    structuredBridgeJournalPath: () => journalPath,
    codexAdoptJournalPath: () => undefined,
    readBridgeTurnJournal,
    selectRestorableBridgeTurns,
    planBridgeTurnRecovery,
    restoreCodexAdoptTurns,
    antigravityScheduledEntriesForAttach: () => [],
    reapplyAntigravityScheduledFireRouting: () => {},
    shouldSynthesizeJournalInterruption: () => false,
    selectStaleRestoredJournalTurns: () => [],
    scanRestartInterruption: () => {},
    reconcileAntigravityDaemonStateAfterAttach: () => {},
    emitReadyCodexTurns: () => {},
    existsSync,
    statSync,
    fsWatch: () => undefined,
    codexBridgeIngest: () => {},
    codexBridgeStartTimer: () => {},
    checkpointStructuredBridgeRecovery: () => {},
    log: () => {},
    send: (message: any) => messages.push(message),
    traexAutoModelRuntimeEligible: () => false,
    sanitizeQoderRuntimeMode: (mode: unknown) => mode,
    readFreshPiSessionState: () => observed,
    piSessionStateScratchMappings: undefined,
  };
  scope.publishActiveRuntime = loadWorkerFunction('publishActiveRuntime', scope);
  scope.codexBridgeAttach = loadWorkerFunction('codexBridgeAttach', scope);
  return scope;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pi-runtime-recovery-'));
  transcript = join(root, `2027-01-01T00-00-00-000Z_${SID}.jsonl`);
  now = Date.now();
  resetPiPendingTurnState();
});

afterEach(() => {
  resetPiPendingTurnState();
  rmSync(root, { recursive: true, force: true });
});

describe('Pi native runtime recovery', () => {
  it('never publishes journal history as live; it seeds only Pi’s current observed selection once', () => {
    writeTranscript([
      { type: 'session', version: 3, id: SID, cwd: root },
      { type: 'model_change', provider: 'probe', modelId: 'history-A', timestamp: new Date(now - 10_000).toISOString() },
      { type: 'message', timestamp: new Date(now - 9_000).toISOString(), message: { role: 'user', content: [{ type: 'text', text: 'old' }] } },
      { type: 'message', timestamp: new Date(now - 8_000).toISOString(), message: { role: 'assistant', model: 'history-A', content: [{ type: 'text', text: 'old answer' }], stopReason: 'stop' } },
      { type: 'message', timestamp: new Date(now - 100).toISOString(), message: { role: 'user', content: [{ type: 'text', text: 'pending' }] } },
    ]);
    const journal = join(root, 'session.json.structured');
    const marked = new CodexBridgeQueue(() => now);
    marked.mark('pending-turn', 'pending', now - 100);
    checkpointCodexAdoptTurns(journal, transcript, marked, 0);
    const messages: any[] = [];
    const observed: PiActiveSessionState = {
      sessionId: SID, sessionFile: transcript, sessionFileOffset: 0,
      runtimeModel: 'launch-B', reason: 'startup', updatedAtMs: now,
    };
    const scope = makeScope(observed, messages, journal);
    scope.codexBridgeAttach(transcript, 'baseline-existing');

    const runtime = messages.filter(message => message.type === 'active_runtime');
    expect(runtime).toHaveLength(1);
    expect(runtime[0]).toMatchObject({ model: 'launch-B', seeded: true });
    expect(runtime.some(message => message.model === 'history-A')).toBe(false);
    expect(messages.filter(message => message.type === 'pi_transcript_runtime').at(-1))
      .toMatchObject({ path: transcript });
  });

  it('also seeds an empty new session from the native selection instead of waiting for an assistant', () => {
    writeTranscript([{ type: 'session', version: 3, id: SID, cwd: root }]);
    const messages: any[] = [];
    const observed: PiActiveSessionState = {
      sessionId: SID, sessionFile: transcript, sessionFileOffset: 0,
      runtimeModel: 'fresh-selection', reason: 'new', updatedAtMs: now,
    };
    const scope = makeScope(observed, messages);
    scope.codexBridgeAttach(transcript, 'fresh-empty', 0);
    expect(messages.filter(message => message.type === 'active_runtime'))
      .toHaveLength(1);
    expect(messages.find(message => message.type === 'active_runtime'))
      .toMatchObject({ model: 'fresh-selection', seeded: true });
  });

  it.each([
    {
      name: 'virtual selection survives a physical assistant tail',
      selected: 'virtual-V',
      records: [
        { type: 'session', version: 3, id: SID, cwd: root },
        { type: 'model_change', id: 'mc-v', parentId: null, provider: 'catalog', modelId: 'virtual-V' },
        { type: 'message', id: 'a-v', parentId: 'mc-v', message: { role: 'assistant', provider: 'physical', model: 'physical-P', content: [], stopReason: 'stop' } },
      ],
    },
    {
      name: 'current selection survives an abandoned-branch model tail',
      selected: 'model-A',
      records: [
        { type: 'session', version: 3, id: SID, cwd: root },
        { type: 'model_change', id: 'mc-a', parentId: null, provider: 'catalog', modelId: 'model-A' },
        { type: 'message', id: 'a-a', parentId: 'mc-a', message: { role: 'assistant', provider: 'catalog', model: 'model-A', content: [], stopReason: 'stop' } },
        { type: 'model_change', id: 'mc-b', parentId: 'a-a', provider: 'catalog', modelId: 'model-B' },
        { type: 'message', id: 'a-b', parentId: 'mc-b', message: { role: 'assistant', provider: 'catalog', model: 'model-B', content: [], stopReason: 'stop' } },
      ],
    },
  ])('seeds a positive-offset /resume using Pi’s selection: $name', ({ selected, records }) => {
    writeTranscript(records);
    const messages: any[] = [];
    const observed: PiActiveSessionState = {
      sessionId: SID, sessionFile: transcript, sessionFileOffset: 128,
      runtimeModel: selected, reason: 'resume', updatedAtMs: now,
    };
    const scope = makeScope(observed, messages);
    scope.codexBridgeAttach(transcript, 'fresh-empty', 128);

    const runtime = messages.filter(message => message.type === 'active_runtime');
    expect(runtime).toHaveLength(1);
    expect(runtime[0]).toMatchObject({ model: selected, seeded: true });
    expect(runtime.some(message => message.model === 'physical-P' || message.model === 'model-B')).toBe(false);

    loadWorkerFunction('codexBridgeDetachFile', scope)();
    expect(messages.filter(message => message.type === 'pi_transcript_runtime').at(-1))
      .toMatchObject({ path: null });
  });

  it('clears the path on stop and re-publishes the same path on reattach', () => {
    writeTranscript([{ type: 'session', version: 3, id: SID, cwd: root }]);
    const observed: PiActiveSessionState = {
      sessionId: SID, sessionFile: transcript, sessionFileOffset: 0,
      runtimeModel: 'model-A', reason: 'resume', updatedAtMs: now,
    };
    const messages: any[] = [];
    const scope = makeScope(observed, messages);
    Object.assign(scope, {
      codexServiceTierTracker: { bind() {}, observe() {}, detach() {} },
      resetThinkingChannel() {}, stopAllCursorCot() {}, stopAllAntigravityCot() {}, stopKimiActivityObserver() {},
      ompRetiredTranscriptPaths: new Set(), ebsdRetiredTranscriptPaths: new Set(),
    });
    scope.codexBridgeAttach(transcript, 'fresh-empty', 0);
    loadWorkerFunction('stopCodexBridge', scope)();
    expect(messages.filter(message => message.type === 'pi_transcript_runtime').at(-1))
      .toMatchObject({ path: null });

    scope.codexBridgeAttach(transcript, 'fresh-empty', 0);
    const paths = messages.filter(message => message.type === 'pi_transcript_runtime').map(message => message.path);
    expect(paths).toEqual([transcript, null, transcript]);
  });

  it('publishes each native model/tree selection once as live, never as a historical seed', () => {
    writeTranscript([{ type: 'session', version: 3, id: SID, cwd: root }]);
    const observed: PiActiveSessionState = {
      sessionId: SID, sessionFile: transcript, sessionFileOffset: 0,
      runtimeModel: 'virtual-V', reason: 'model-select', updatedAtMs: now,
    };
    const messages: any[] = [];
    const scope = makeScope(observed, messages);
    const publish = loadWorkerFunction('publishPiLiveRuntimeObservation', scope);
    publish(transcript);
    publish(transcript);
    observed.updatedAtMs = now + 1;
    observed.runtimeModel = 'model-A';
    observed.reason = 'tree';
    publish(transcript);

    const runtime = messages.filter(message => message.type === 'active_runtime');
    expect(runtime.map(message => ({ model: message.model, seeded: message.seeded }))).toEqual([
      { model: 'virtual-V', seeded: undefined },
      { model: 'model-A', seeded: undefined },
    ]);
  });
});
