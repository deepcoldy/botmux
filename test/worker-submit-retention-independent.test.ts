import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClaudeCodeAdapter } from '../src/adapters/cli/claude-code.js';
import { BridgeTurnQueue, CLI_QUEUE_HOLD_MAX_MS, makeFingerprint } from '../src/services/bridge-turn-queue.js';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import { InputDeliveryEvidenceTracker } from '../src/services/input-delivery-evidence.js';
import { createSubmitFailureChainController } from '../src/services/submit-failure-chain.js';
import { combineSubmitCurrentFences, decideSubmitConfirmationAction, settleDeferredSubmitConfirmation } from '../src/services/submit-confirmation.js';
import { buildSubmitMessagePreview } from '../src/services/submit-notification.js';
import { claudeComposerHoldsInput, decideSessionStartGatedSubmitWarning, diagnoseBackendSubmitFailure, shouldWaitThroughBusyTurn, SUBMIT_BUSY_TURN_MAX_WAITS, SUBMIT_POST_SESSION_START_GRACE_MS } from '../src/services/submit-failure-diagnosis.js';
import { appendBridgeTurnJournalEntry, BridgeRestoreGate, clearBridgeTurnJournal, planBridgeTurnRecovery, readBridgeTurnJournal, removeBridgeTurnJournalEntry, selectRestorableBridgeTurns, writeBridgeTurnJournal } from '../src/services/bridge-turn-journal.js';
import { drainTranscript, splitTranscriptEventsByCutoff, type TranscriptEvent } from '../src/services/claude-transcript.js';
import { IdleDetector } from '../src/utils/idle-detector.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const roots: string[] = [];
const chains: ReturnType<typeof createSubmitFailureChainController>[] = [];
const startedAt = Date.parse('2026-12-10T08:00:00Z');
const firstText = 'Investigate the slow original request';
const secondText = 'Report its current status';
const ttl = 120_000;
const warningWindow = 20_000 * (SUBMIT_BUSY_TURN_MAX_WAITS + 3);
const user = (uuid: string, content: string): TranscriptEvent => ({ type: 'user', uuid, timestamp: new Date().toISOString(), message: { role: 'user', content } });
const final = (uuid: string): TranscriptEvent => ({ type: 'assistant', uuid, timestamp: new Date().toISOString(), message: { role: 'assistant', content: [{ type: 'text', text: `answer ${uuid}` }], stop_reason: 'end_turn' } });
const terminal = (uuid: string): TranscriptEvent => ({ type: 'system', subtype: 'turn_duration', uuid, timestamp: new Date().toISOString() });

describe('native terminal timestamp restores pending receipt grace', () => {
  async function finishedPredecessor() {
    const h = setup();
    h.detector.observeProgramStatus({ state: 'working' });
    h.arm();
    await vi.advanceTimersByTimeAsync(warningWindow);
    expect(h.warnings()).toHaveLength(1);
    expect(h.q.pruneExpired(ttl)).toEqual([]);
    h.ingest(final('a-first'), terminal('t-first'));
    expect(h.q.drainEmittable({ explicitTerminalOnly: true }).map(t => t.turnId)).toEqual(['first']);
    removeBridgeTurnJournalEntry(h.journal, 'first');
    return h;
  }

  it('preserves post-predecessor grace and exact late attribution across worker restart', async () => {
    const h = await finishedPredecessor();
    expect(h.q.pruneExpired(ttl)).toEqual([]);
    const recovered = h.restore();
    expect(recovered.pruneExpired(ttl)).toEqual([]);
    recovered.ingest([user('u-second', secondText), final('a-second'), terminal('t-second')], h.transcript);
    expect(recovered.drainEmittable({ explicitTerminalOnly: true }).filter(t => t.turnId === 'second')
      .map(t => t.assistantUuids)).toEqual([['a-second']]);
    expect(recovered.drainEmittable({ explicitTerminalOnly: true })).toEqual([]);
    h.noWrites();
  });

  it('does not renew the absolute grace deadline across repeated restarts', async () => {
    const h = await finishedPredecessor();
    const endedAt = Date.now();
    for (const elapsed of [0, 30_000, 90_000, ttl]) {
      vi.setSystemTime(endedAt + elapsed);
      const restored = h.restore();
      expect(restored.pruneExpired(ttl)).toEqual([]);
      expect(restored.peek().find(t => t.turnId === 'second')?.heldWhileBusyAtMs).toBe(endedAt);
    }
    vi.setSystemTime(endedAt + ttl + 1);
    expect(h.restore().pruneExpired(ttl).map(t => t.turnId)).toEqual(['second']);
    h.noWrites();
  });

  it('uses the native timestamp even if the first worker only observes the terminal later', async () => {
    const h = setup();
    await vi.advanceTimersByTimeAsync(300_000);
    const endedAt = Date.now();
    const end = terminal('t-first');
    const answer = final('a-first');
    await vi.advanceTimersByTimeAsync(30_000);
    h.q.pruneExpired(ttl); // A poll clock is weaker than the exact native end time.
    h.ingest(answer, end);
    h.q.drainEmittable({ explicitTerminalOnly: true });
    removeBridgeTurnJournalEntry(h.journal, 'first');
    expect(h.q.peek().find(t => t.turnId === 'second')?.heldWhileBusyAtMs).toBe(endedAt);
    expect(h.restore().peek().find(t => t.turnId === 'second')?.heldWhileBusyAtMs).toBe(endedAt);
    vi.setSystemTime(endedAt + ttl + 1);
    expect(h.q.pruneExpired(ttl).map(t => t.turnId)).toEqual(['second']);
    expect(h.restore().pruneExpired(ttl).map(t => t.turnId)).toEqual(['second']);
  });

  it.each(['missing', 'future', 'before-mark', 'beyond-cap', 'sidechain'] as const)(
    'does not invent a restart hold from a %s terminal timestamp', kind => {
      const h = setup({ noPrior: true });
      vi.setSystemTime(startedAt + 300_000);
      const end = terminal('unowned-terminal');
      if (kind === 'missing') delete end.timestamp;
      if (kind === 'future') end.timestamp = new Date(Date.now() + 60_000).toISOString();
      if (kind === 'before-mark') end.timestamp = new Date(startedAt - 1).toISOString();
      if (kind === 'beyond-cap') {
        vi.setSystemTime(startedAt + CLI_QUEUE_HOLD_MAX_MS + 1);
        end.timestamp = new Date().toISOString();
      }
      if (kind === 'sidechain') (end as any).isSidechain = true;
      h.ingest(end);
      expect(h.restore().pruneExpired(ttl).map(t => t.turnId)).toEqual(['second']);
    },
  );

  it('reconstructs the same grace when the predecessor journal clear never committed', async () => {
    const h = setup();
    await vi.advanceTimersByTimeAsync(300_000);
    h.q.pruneExpired(ttl);
    h.ingest(final('a-first'), terminal('t-first'));
    h.q.drainEmittable({ explicitTerminalOnly: true });
    // Crash before clearing first: both journal entries still exist on disk.
    const recovered = h.restore();
    expect(recovered.pruneExpired(ttl)).toEqual([]);
    recovered.ingest([user('u-second', secondText), final('a-second'), terminal('t-second')], h.transcript);
    expect(recovered.drainEmittable({ explicitTerminalOnly: true }).filter(t => t.turnId === 'second')
      .map(t => t.assistantUuids)).toEqual([['a-second']]);
  });
});

afterEach(() => {
  chains.splice(0).forEach(chain => chain.clear());
  roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true }));
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function setup(opts: { pendingAttempt?: number; noPrior?: boolean } = {}) {
  vi.useFakeTimers();
  vi.setSystemTime(startedAt);
  const root = mkdtempSync(join(tmpdir(), 'submit-retention-independent-'));
  roots.push(root);
  const journal = join(root, 'journal.json');
  const transcript = join(root, 'transcript.jsonl');
  const events: TranscriptEvent[] = [];
  const q = new BridgeTurnQueue();
  const chain = createSubmitFailureChainController();
  chains.push(chain);
  const adapter = createClaudeCodeAdapter();
  const detector = new IdleDetector(adapter);
  const evidence = new InputDeliveryEvidenceTracker();
  const backend = { write: vi.fn(), sendText: vi.fn(), sendSpecialKeys: vi.fn() };
  const scope: Record<string, any> = {
    backend, cliAdapter: adapter, idleDetector: detector,
    lastInitConfig: { cliId: 'claude-code' }, cliSpawnGeneration: 1,
    cliRestartInProgress: false, effectiveBackendType: 'tmux',
    readyGate: { isArmed: true }, sessionStartSignalAtMs: startedAt,
    usageLimitTracker: { currentTurn: () => 1, detectedThisTurn: () => false },
    inputDeliveryEvidence: evidence, codexBridgeQueue: new CodexBridgeQueue(),
    bridgeQueue: q, submitFailureChains: chain,
    combineSubmitCurrentFences, settleDeferredSubmitConfirmation, decideSubmitConfirmationAction,
    submitActivityEvidenceSince: () => 'pty-output',
    SUBMIT_DEFERRED_RECHECK_MS: 20_000, SUBMIT_DEFERRED_RECHECK_MAX_ATTEMPTS: 2,
    SUBMIT_DIAG_BUSY_SILENCE_MAX_EXTRA: SUBMIT_BUSY_TURN_MAX_WAITS,
    SUBMIT_DIAG_ACTIVE_SILENCE_MAX_EXTRA: 3, unscopedSubmitFailureChainSequence: 0,
    SUBMIT_POST_SESSION_START_GRACE_MS,
    captureBackendScreen: () => '', lastPtyActivityAtMs: startedAt,
    backendScreenEvidenceIsAuthoritativeForMutation: () => false,
    diagnoseBackendSubmitFailure, decideSessionStartGatedSubmitWarning, shouldWaitThroughBusyTurn,
    claudeComposerHoldsInput, busyProbeRegion: (text: string) => text,
    redriveRejectedStructuredReady: vi.fn(), deferNativeCodexInputCommit: () => false,
    queuePostSubmitNativeSessionTitle: vi.fn(), codexBridgeNoteUnprovenCliSessionId: vi.fn(),
    buildSubmitMessagePreview, cliName: () => 'Claude', currentBotmuxTurnId: 'second',
    emitTurnTerminal: vi.fn(), log: vi.fn(), send: vi.fn(), t: (key: string) => key,
    structuredTurnsWithSubmitNotice: new Set(), bridgeFingerprintScanLastMs: new Map(),
    bridgeFingerprintLastFullScanMs: new Map(), bridgeFingerprintLastAbstain: new Map(),
    journalBridgeTurnClear: vi.fn((id: string, attempt?: number) => removeBridgeTurnJournalEntry(journal, id, attempt)),
  };
  scope.submitUnconfirmedNotice = loadWorkerFunction('submitUnconfirmedNotice', scope);
  scope.dropFailedBridgeMark = vi.fn(loadWorkerFunction('dropFailedBridgeMark', scope));
  const schedule = loadWorkerFunction('scheduleSubmitFailureNotify', scope);
  function mark(id: string, text: string, attempt?: number) {
    q.mark(id, makeFingerprint(text), Date.now(), text, attempt);
    appendBridgeTurnJournalEntry(journal, { turnId: id, dispatchAttempt: attempt, markTimeMs: Date.now(), fingerprint: makeFingerprint(text), contentNormalized: text, jsonlPath: transcript, offsetAtMark: Buffer.byteLength(events.map(e => JSON.stringify(e) + '\n').join('')) });
  }
  function ingest(...next: TranscriptEvent[]) {
    events.push(...next);
    writeFileSync(transcript, events.map(e => JSON.stringify(e) + '\n').join(''));
    q.ingest(next, transcript);
  }
  writeFileSync(transcript, '');
  if (!opts.noPrior) { mark('first', firstText); ingest(user('u-first', firstText)); }
  mark('second', secondText, opts.pendingAttempt);
  evidence.start({ turnId: 'second', dispatchAttempt: opts.pendingAttempt, cliGeneration: 1 }, Date.now());
  const recheck = vi.fn<() => any>(() => false);
  const confirmed = vi.fn();
  const arm = (failure?: string) => schedule(secondText, recheck, 'transcript', 'second', failure, 1,
    { turnId: 'second', dispatchAttempt: opts.pendingAttempt }, 'failed', false, confirmed);
  const warnings = () => scope.send.mock.calls.filter(([m]: any[]) => m.type === 'user_notify');
  const noWrites = () => {
    expect(backend.write).not.toHaveBeenCalled();
    expect(backend.sendText).not.toHaveBeenCalled();
    expect(backend.sendSpecialKeys).not.toHaveBeenCalled();
  };
  const restore = () => {
    const recovered = new BridgeTurnQueue();
    const restoreScope = {
      bridgeRestoreGate: new BridgeRestoreGate(), bridgeTurnJournalFilePath: () => journal,
      bridgeJsonlPath: transcript, bridgeLiveCliStartedAtMs: undefined,
      readBridgeTurnJournal, selectRestorableBridgeTurns, writeBridgeTurnJournal, clearBridgeTurnJournal,
      statSync, planBridgeTurnRecovery, drainTranscript, splitTranscriptEventsByCutoff,
      bridgeQueue: recovered, rememberTurnLinkRefMode: vi.fn(),
      backgroundTaskTracker: { liveSinceMsValue: () => 0 }, observeModelFallbackEvents: vi.fn(),
      log: vi.fn(), send: vi.fn(),
    };
    expect(loadWorkerFunction('tryRestoreInterruptedBridgeTurns', restoreScope)()).toBe(true);
    return recovered;
  };
  return { q, chain, scope, detector, evidence, backend, journal, transcript, events, mark, ingest, recheck, confirmed, arm, warnings, noWrites, restore };
}

describe('independent submit retention adversarial probes', () => {
  it('keeps one warning and one exact reply through periodic cleanup during a long predecessor', async () => {
    const h = setup();
    h.detector.observeProgramStatus({ state: 'working' });
    h.arm();
    const timer = setInterval(() => { expect(h.q.pruneExpired(ttl)).toEqual([]); }, 5_000);
    await vi.advanceTimersByTimeAsync(warningWindow);
    clearInterval(timer);
    expect(h.warnings()).toHaveLength(1);
    expect(h.chain.size()).toBe(0);
    expect(readBridgeTurnJournal(h.journal).map(e => e.turnId)).toContain('second');
    h.ingest(final('a-first'), terminal('t-first'));
    expect(h.q.drainEmittable({ explicitTerminalOnly: true }).map(t => t.turnId)).toEqual(['first']);
    h.ingest(user('u-second', secondText), final('a-second'), terminal('t-second'));
    expect(h.q.drainEmittable({ explicitTerminalOnly: true }).map(t => ({ id: t.turnId, uuids: t.assistantUuids })))
      .toEqual([{ id: 'second', uuids: ['a-second'] }]);
    expect(h.q.drainEmittable()).toEqual([]);
    h.noWrites();
  });

  it.each(['cancel', 'generation', 'backend', 'restart'] as const)('fences a suspended old callback after manual %s', async kind => {
    const h = setup();
    let resolve!: (value: boolean) => void;
    h.recheck.mockImplementation(() => new Promise<boolean>(done => { resolve = done; }));
    const key = h.arm();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.recheck).toHaveBeenCalledTimes(1);
    if (kind === 'cancel') h.chain.observeTerminal(key);
    if (kind === 'generation') h.scope.cliSpawnGeneration++;
    if (kind === 'backend') h.scope.backend = { write: vi.fn() };
    if (kind === 'restart') h.scope.cliRestartInProgress = true;
    h.q.dropPendingTurn('second');
    removeBridgeTurnJournalEntry(h.journal, 'second');
    h.mark('second', 'Replacement input belongs to a new lifecycle');
    resolve(false);
    await vi.advanceTimersByTimeAsync(0);
    // Bun's shim drains one microtask layer per call; the second layer runs the
    // controller's Promise.finally cleanup after the stale callback returns.
    await vi.advanceTimersByTimeAsync(0);
    expect(h.q.peek().find(t => t.turnId === 'second')?.contentNormalized).toBe('Replacement input belongs to a new lifecycle');
    expect(h.warnings()).toEqual([]);
    expect(h.scope.dropFailedBridgeMark).not.toHaveBeenCalled();
    expect(h.scope.redriveRejectedStructuredReady).not.toHaveBeenCalled();
    expect(h.confirmed).not.toHaveBeenCalled();
    expect(h.chain.size()).toBe(0);
    h.noWrites();
  });

  it('does not transfer an ordinary hold to a different dispatch attempt or a nonexistent mark', () => {
    const h = setup({ pendingAttempt: 2 });
    expect(h.q.hasPendingInputHold('second')).toBe(false);
    expect(h.q.hasPendingInputHold('second', 1)).toBe(false);
    expect(h.q.hasPendingInputHold('missing', 2)).toBe(false);
    expect(h.q.hasPendingInputHold('second', 2)).toBe(true);
    h.q.dropPendingTurn('second', 2);
    expect(h.q.hasPendingInputHold('second', 2)).toBe(false);
  });

  it('still clears an explicit durable failed attempt while preserving its successor', async () => {
    const h = setup({ pendingAttempt: 1 });
    h.mark('second', 'The durable retry belongs only to attempt two', 2);
    h.arm();
    await vi.advanceTimersByTimeAsync(warningWindow);
    expect(h.q.peek().filter(t => t.turnId === 'second').map(t => t.dispatchAttempt)).toEqual([2]);
    expect(h.scope.emitTurnTerminal).toHaveBeenCalledExactlyOnceWith('second', 'failed', 'submit_unconfirmed', 1);
    expect(h.warnings()).toEqual([]);
    h.noWrites();
  });

  it('keeps hard rejection cleanup even when the predecessor is still busy', () => {
    const h = setup();
    h.arm('explicit-input-rejected');
    expect(h.q.peek().some(t => t.turnId === 'second')).toBe(false);
    expect(readBridgeTurnJournal(h.journal).some(e => e.turnId === 'second')).toBe(false);
    expect(h.warnings()).toHaveLength(1);
    expect(h.chain.size()).toBe(0);
    h.noWrites();
  });

  it('recovers after the warning was sent but before any native receipt was persisted', async () => {
    const h = setup();
    h.detector.observeProgramStatus({ state: 'working' });
    h.arm();
    await vi.advanceTimersByTimeAsync(warningWindow);
    expect(h.warnings()).toHaveLength(1);
    // Crash boundary: volatile queue and warning timer are discarded; the journal is real disk state.
    h.chain.clear();
    const recovered = h.restore();
    expect(recovered.pruneExpired(ttl)).toEqual([]);
    recovered.ingest([final('a-first'), terminal('t-first'), user('u-second', secondText), final('a-second'), terminal('t-second')], h.transcript);
    expect(recovered.drainEmittable({ explicitTerminalOnly: true }).filter(t => t.turnId === 'second').map(t => t.assistantUuids)).toEqual([['a-second']]);
    expect(recovered.drainEmittable()).toEqual([]);
    h.noWrites();
  });

  it('recovers a persisted native user before its assistant and terminal append', async () => {
    const h = setup();
    h.detector.observeProgramStatus({ state: 'working' });
    h.arm();
    await vi.advanceTimersByTimeAsync(warningWindow);
    h.ingest(final('a-first'), terminal('t-first'), user('u-second', secondText));
    h.chain.clear();
    const recovered = h.restore();
    await vi.advanceTimersByTimeAsync(CLI_QUEUE_HOLD_MAX_MS + ttl + 1);
    expect(recovered.pruneExpired(ttl)).toEqual([]);
    recovered.ingest([final('a-second'), terminal('t-second')], h.transcript);
    expect(recovered.drainEmittable({ explicitTerminalOnly: true }).filter(t => t.turnId === 'second').map(t => t.assistantUuids)).toEqual([['a-second']]);
    h.noWrites();
  });

  it('never refreshes an unaccepted hold merely by checking it and expires after the busy cap plus grace', async () => {
    const h = setup();
    h.detector.observeProgramStatus({ state: 'working' });
    h.arm();
    for (let elapsed = 0; elapsed < CLI_QUEUE_HOLD_MAX_MS; elapsed += 20_000) {
      await vi.advanceTimersByTimeAsync(20_000);
      expect(h.q.pruneExpired(ttl)).toEqual([]);
      expect(h.q.hasPendingInputHold('second')).toBe(true);
    }
    await vi.advanceTimersByTimeAsync(ttl + 1);
    for (let i = 0; i < 100; i++) h.q.hasPendingInputHold('second');
    expect(h.q.pruneExpired(ttl).map(t => t.turnId)).toEqual(['second']);
    expect(h.q.hasPendingInputHold('second')).toBe(false);
    expect(h.warnings()).toHaveLength(1);
    expect(h.chain.size()).toBe(0);
    h.noWrites();
  });
});
