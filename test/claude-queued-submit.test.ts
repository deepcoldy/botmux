/**
 * A message typed while Claude runs a turn is often recorded as a bare
 * `queue-operation enqueue` without its text; the text lands only when the
 * queue releases it. The real adapter receipt check drives the real deferred
 * confirmation chain here, over a transcript file and a fake clock.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClaudeCodeAdapter } from '../src/adapters/cli/claude-code.js';
import type { PtyHandle } from '../src/adapters/cli/types.js';
import { CLI_QUEUE_HOLD_MAX_MS } from '../src/services/bridge-turn-queue.js';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import { InputDeliveryEvidenceTracker } from '../src/services/input-delivery-evidence.js';
import { createSubmitFailureChainController } from '../src/services/submit-failure-chain.js';
import { combineSubmitCurrentFences, decideSubmitConfirmationAction, settleDeferredSubmitConfirmation } from '../src/services/submit-confirmation.js';
import { buildSubmitMessagePreview } from '../src/services/submit-notification.js';
import { claudeComposerHoldsInput, decideSessionStartGatedSubmitWarning, diagnoseBackendSubmitFailure, shouldWaitForCliQueue, shouldWaitThroughBusyTurn } from '../src/services/submit-failure-diagnosis.js';
import { stripAnsiScreenText } from '../src/utils/idle-detector.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const T0 = Date.parse('2026-12-10T08:00:00Z');
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const FIRST = 'Investigate the slow original request';
const SECOND_TEXT = 'Report its current status in one line';
const THIRD = 'And list every file you touched';

let root: string;
let transcript: string;
let chains: ReturnType<typeof createSubmitFailureChainController>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  root = mkdtempSync(join(tmpdir(), 'claude-queued-submit-'));
  const project = join(root, 'projects', '-work');
  mkdirSync(project, { recursive: true });
  transcript = join(project, 'session.jsonl');
  writeFileSync(transcript, '');
  chains = createSubmitFailureChainController();
});

afterEach(() => {
  chains.clear();
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

const append = (event: Record<string, unknown>): void =>
  appendFileSync(transcript, `${JSON.stringify({ timestamp: new Date().toISOString(), ...event })}\n`);
const queueOp = (operation: string, extra: Record<string, unknown> = {}): void =>
  append({ type: 'queue-operation', operation, sessionId: 'native', ...extra });
const user = (content: string): void => append({ type: 'user', message: { role: 'user', content } });
const turnEnds = (): void => append({ type: 'system', subtype: 'turn_duration' });
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

function worker() {
  const adapter = createClaudeCodeAdapter();
  const evidence = new InputDeliveryEvidenceTracker();
  const pty = {
    write: vi.fn(), sendText: vi.fn(() => true), sendSpecialKeys: vi.fn(() => true),
    sendBracketedPaste: vi.fn(() => true), claudeJsonlPath: transcript,
  };
  const scope: Record<string, any> = {
    backend: pty, cliAdapter: adapter, adapterInputHandle: (backend: unknown) => backend,
    idleDetector: { programStatusHeldWorking: () => false },
    lastInitConfig: { cliId: 'claude-code' }, cliSpawnGeneration: 1, cliGenerationTurnWrites: 2,
    cliRestartInProgress: false, effectiveBackendType: 'tmux',
    readyGate: { isArmed: true }, sessionStartSignalAtMs: T0 - MINUTE,
    lateStartupSessionStartAfterFallbackWrite: false, lateStartupFirstInputReplay: null,
    closeRequested: false, webTerminalInputGeneration: 0, cliInterruptGeneration: 0,
    retiredTurnIds: new Set(), turnTerminalEmitted: () => false,
    isFlushing: false, injectionFlushing: false, commandLineWritesPending: 0, cliSubmissionInFlight: null,
    pendingMessages: [], pendingRawInputs: [], pendingInjections: [], pendingSessionRename: null,
    currentInputDeliveryQuarantine: () => null, probeStartupBlocker: () => false,
    flushPending: vi.fn(async () => {}), flushPendingInjections: vi.fn(async () => {}),
    usageLimitTracker: { currentTurn: () => 1, detectedThisTurn: () => false },
    inputDeliveryEvidence: evidence, codexBridgeQueue: new CodexBridgeQueue(), bridgeQueue: undefined,
    submitFailureChains: chains,
    combineSubmitCurrentFences, settleDeferredSubmitConfirmation, decideSubmitConfirmationAction,
    submitActivityEvidenceSince: () => 'pty-output',
    SUBMIT_DEFERRED_RECHECK_MS: 20 * SECOND, SUBMIT_DEFERRED_RECHECK_MAX_ATTEMPTS: 2,
    SUBMIT_DIAG_BUSY_SILENCE_MAX_EXTRA: 12, SUBMIT_DIAG_ACTIVE_SILENCE_MAX_EXTRA: 3,
    SUBMIT_POST_SESSION_START_GRACE_MS: 10 * SECOND, CLI_QUEUE_HOLD_MAX_MS,
    unscopedSubmitFailureChainSequence: 0,
    screen: 'Claude is thinking', captureBackendScreen: () => scope.screen, lastPtyActivityAtMs: T0,
    backendScreenEvidenceIsAuthoritativeForMutation: () => true, stripAnsiScreenText,
    diagnoseBackendSubmitFailure, decideSessionStartGatedSubmitWarning,
    shouldWaitForCliQueue, shouldWaitThroughBusyTurn,
    claudeComposerHoldsInput, busyProbeRegion: (text: string) => text,
    redriveRejectedStructuredReady: vi.fn(), deferNativeCodexInputCommit: () => false,
    queuePostSubmitNativeSessionTitle: vi.fn(), dropFailedBridgeMark: vi.fn(),
    buildSubmitMessagePreview, cliName: () => 'Claude', currentBotmuxTurnId: undefined,
    emitTurnTerminal: vi.fn(), log: vi.fn(), send: vi.fn(), t: (key: string) => key,
    submitUnconfirmedNotice: ({ turnId }: { turnId?: string }) => ({ type: 'user_notify', turnId }),
  };
  const schedule = loadWorkerFunction('scheduleSubmitFailureNotify', scope);
  const confirmed: string[] = [];

  /** Deliver one input the way flushPending does; `onEnter` is Claude's reaction. */
  async function send(turnId: string, text: string, onEnter: () => void = () => {}) {
    evidence.start({ turnId, cliGeneration: 1 }, Date.now(), 0, 0);
    let reacted = false;
    pty.sendSpecialKeys.mockImplementation(() => {
      if (!reacted) { reacted = true; onEnter(); }
      return true;
    });
    const writing = adapter.writeInput(pty as unknown as PtyHandle, text);
    await pass(8 * SECOND);
    const result = await writing;
    if (result?.submitted === false) {
      schedule(text, result.recheck, 'transcript', turnId, undefined, 1, { turnId }, 'failed', false,
        () => { confirmed.push(turnId); });
    }
    return result;
  }
  const warned = (): string[] => scope.send.mock.calls.map(([message]: any[]) => message.turnId);
  const pastes = (): string[] => pty.sendBracketedPaste.mock.calls.map((call: unknown[]) => String(call[0]));
  return { scope, pty, send, warned, confirmed, pastes };
}

describe('an input Claude queued without recording its text', () => {
  it('waits out the running turn and confirms once the text is recorded', async () => {
    const w = worker();
    user(FIRST);
    await w.send('second', SECOND_TEXT, () => queueOp('enqueue'));
    // Off the 20s recheck beat, so that one lands between dequeue and record.
    await pass(6 * MINUTE + 10 * SECOND);
    turnEnds();
    queueOp('dequeue');
    // A prompt hook holds the record back for a while.
    await pass(15 * SECOND);
    user(SECOND_TEXT);
    await pass(MINUTE);
    expect(w.warned()).toEqual([]);
    expect(w.confirmed).toEqual(['second']);
    expect(w.pastes()).toEqual([SECOND_TEXT]);
    expect(chains.size()).toBe(0);
  });

  it('returns the actual dequeue timestamp through the adapter recheck, including after grace', async () => {
    const w = worker();
    const result = await w.send('second', SECOND_TEXT, () => queueOp('enqueue'));
    if (!result?.recheck) throw new Error('expected an unconfirmed adapter recheck');
    const dequeueAtMs = Date.now();
    queueOp('dequeue');

    const duringGrace = await result.recheck();
    expect(duringGrace).toMatchObject({
      submitted: false,
      maybeQueued: true,
      queueDequeueAtMs: dequeueAtMs,
    });

    await pass(30 * SECOND);
    const afterGrace = await result.recheck();
    expect(afterGrace).toMatchObject({
      submitted: false,
      queueDequeueAtMs: dequeueAtMs,
    });
    expect(afterGrace).not.toHaveProperty('maybeQueued');
  });

  it('clears decisive dequeue evidence when a later popAll returns input to the composer', async () => {
    const w = worker();
    const result = await w.send('second', SECOND_TEXT, () => queueOp('enqueue'));
    if (!result?.recheck) throw new Error('expected an unconfirmed adapter recheck');
    queueOp('dequeue');
    queueOp('popAll');
    const afterPopAll = await result.recheck();
    expect(afterPopAll).toMatchObject({ submitted: false, maybeQueued: true });
    expect(afterPopAll).not.toHaveProperty('queueDequeueAtMs');
  });

  it('does not skip the full receipt fan-out when dequeue evidence is present', async () => {
    const w = worker();
    const result = await w.send('second', SECOND_TEXT, () => queueOp('enqueue'));
    if (!result?.recheck) throw new Error('expected an unconfirmed adapter recheck');
    await result.recheck();
    await result.recheck();
    await result.recheck();

    // The fourth queued recheck would normally take the throttled early return.
    // A definite successful record in a sibling project must win over the new
    // dequeue evidence instead of being skipped by that return.
    const siblingDir = join(root, 'projects', '-other');
    mkdirSync(siblingDir, { recursive: true });
    writeFileSync(join(siblingDir, 'other.jsonl'), `${JSON.stringify({
      type: 'user', timestamp: new Date().toISOString(),
      message: { role: 'user', content: SECOND_TEXT },
    })}\n`);
    queueOp('dequeue');
    expect(await result.recheck()).toBe(true);
  });

  it('keeps two such inputs apart while the first of them runs', async () => {
    const w = worker();
    user(FIRST);
    await w.send('second', SECOND_TEXT, () => queueOp('enqueue'));
    await w.send('third', THIRD, () => queueOp('enqueue'));
    await pass(5 * MINUTE);
    turnEnds();
    queueOp('dequeue');
    user(SECOND_TEXT);
    await pass(5 * MINUTE);
    expect(w.confirmed).toEqual(['second']);
    turnEnds();
    queueOp('dequeue');
    user(THIRD);
    await pass(MINUTE);
    expect(w.confirmed).toEqual(['second', 'third']);
    expect(w.warned()).toEqual([]);
  });

  it('confirms an input absorbed by the running turn from its remove record', async () => {
    const w = worker();
    user(FIRST);
    await w.send('second', SECOND_TEXT, () => queueOp('enqueue'));
    await pass(MINUTE);
    queueOp('remove', { reason: 'absorbed_mid_turn', content: SECOND_TEXT });
    await pass(MINUTE);
    expect(w.confirmed).toEqual(['second']);
    expect(w.warned()).toEqual([]);
  });

  it('keeps waiting when an absorbed input could be any of several without text', async () => {
    const w = worker();
    Object.assign(w.scope, { cliGenerationTurnWrites: 1, currentBotmuxTurnId: 'second',
      lateStartupSessionStartAfterFallbackWrite: true, sessionStartSignalAtMs: Date.now() });
    await w.send('second', SECOND_TEXT, () => queueOp('enqueue'));
    await pass(2 * MINUTE);
    queueOp('enqueue');
    await pass(SECOND);
    queueOp('remove', { reason: 'absorbed_mid_turn', content: 'unrelated' });
    await pass(3 * MINUTE);
    expect(w.pastes()).toEqual([SECOND_TEXT]);
    expect(w.warned()).toEqual([]);
    turnEnds();
    queueOp('dequeue');
    user(SECOND_TEXT);
    await pass(MINUTE);
    expect(w.confirmed).toEqual(['second']);
    expect(w.warned()).toEqual([]);
  });

  it('only warns when a first input is still queued at the hold limit', async () => {
    const w = worker();
    Object.assign(w.scope, { cliGenerationTurnWrites: 1, currentBotmuxTurnId: 'second',
      lateStartupSessionStartAfterFallbackWrite: true, sessionStartSignalAtMs: Date.now() });
    await w.send('second', SECOND_TEXT, () => queueOp('enqueue'));
    await pass(CLI_QUEUE_HOLD_MAX_MS + 5 * MINUTE);
    expect(w.warned()).toEqual(['second']);
    expect(w.pastes()).toEqual([SECOND_TEXT]);
  });

  it('does not rewrite a queued first input after a late SessionStart', async () => {
    const run = async (queued: boolean) => {
      writeFileSync(transcript, '');
      const w = worker();
      Object.assign(w.scope, { cliGenerationTurnWrites: 1, currentBotmuxTurnId: 'second',
        lateStartupSessionStartAfterFallbackWrite: true, sessionStartSignalAtMs: Date.now() });
      await w.send('second', SECOND_TEXT, () => { if (queued) queueOp('enqueue'); });
      await pass(5 * MINUTE);
      chains.clear();
      return w.pastes().length;
    };
    expect(await run(true)).toBe(1);
    // The same start without queue evidence is the swallowed-input case.
    expect(await run(false)).toBe(2);
  });
});

describe('an input that really is lost', () => {
  it.each([
    ['nothing was queued', () => {}],
    ['the queued input records another text', () => queueOp('enqueue', { content: 'unrelated' })],
  ])('is reported on the usual schedule when %s', async (_, onEnter) => {
    const w = worker();
    user(FIRST);
    await w.send('second', SECOND_TEXT, onEnter);
    await pass(45 * SECOND);
    expect(w.warned()).toEqual(['second']);
    expect(chains.size()).toBe(0);
  });

  it.each([
    ['runs', () => { turnEnds(); queueOp('dequeue'); user('<peer>unrelated</peer>'); }],
    ['is absorbed', () => queueOp('remove', { reason: 'absorbed_mid_turn', content: 'unrelated' })],
    ['is taken back with the rest of the queue', () => { queueOp('enqueue'); queueOp('popAll'); }],
  ])('is reported once the unrelated queued input %s', async (_, release) => {
    const w = worker();
    user(FIRST);
    await w.send('second', SECOND_TEXT, () => queueOp('enqueue'));
    await pass(6 * MINUTE);
    expect(w.warned()).toEqual([]);
    release();
    await pass(MINUTE);
    expect(w.warned()).toEqual(['second']);
    expect(w.confirmed).toEqual([]);
    expect(chains.size()).toBe(0);
  });

  it('is not hidden by an input queued long before or after the write', async () => {
    const w = worker();
    user(FIRST);
    queueOp('enqueue');
    await pass(SECOND);
    await w.send('second', SECOND_TEXT);
    await pass(30 * SECOND);
    expect(w.warned()).toEqual([]);
    await pass(15 * SECOND);
    expect(w.warned()).toEqual(['second']);
    const probeLate = worker();
    await probeLate.send('third', THIRD, () => { setTimeout(() => queueOp('enqueue'), 5 * MINUTE); queueOp('enqueue'); });
    await pass(6 * MINUTE);
    turnEnds();
    queueOp('dequeue');
    queueOp('dequeue');
    await pass(MINUTE);
    expect(probeLate.warned()).toEqual(['third']);
  });

  it('is not hidden by an entry a killed Claude left in the queue', async () => {
    const w = worker();
    queueOp('enqueue', { content: 'left behind by the killed process' });
    turnEnds();
    await pass(MINUTE);
    user(FIRST);
    await w.send('second', SECOND_TEXT, () => queueOp('enqueue'));
    turnEnds();
    queueOp('dequeue');
    user('<peer>unrelated</peer>');
    await pass(MINUTE);
    expect(w.warned()).toEqual(['second']);
  });

  it.each([
    ['as many inputs were absorbed as were queued', () => queueOp('remove', { reason: 'absorbed_mid_turn', content: 'also unrelated' })],
    ['the other one ran', () => { turnEnds(); queueOp('dequeue'); user('<peer>unrelated</peer>'); }],
  ])('is reported after an ambiguous remove once %s', async (_, release) => {
    const w = worker();
    user(FIRST);
    await w.send('second', SECOND_TEXT, () => { queueOp('enqueue'); queueOp('enqueue'); });
    await pass(MINUTE);
    queueOp('remove', { reason: 'absorbed_mid_turn', content: 'unrelated' });
    await pass(2 * MINUTE);
    expect(w.warned()).toEqual([]);
    release();
    await pass(MINUTE);
    expect(w.warned()).toEqual(['second']);
  });

  it('keeps waiting past the abandonment grace when an ambiguous leave is unresolved', async () => {
    // Three textless items; one unlocatable remove accounts for a peer but the
    // mirror cannot say which slot left. Turn end + the 20s abandonment grace
    // must not discard the survivors: ours may drain late on a slow next start.
    const w = worker();
    user(FIRST);
    await w.send('second', SECOND_TEXT, () => {
      queueOp('enqueue'); queueOp('enqueue'); queueOp('enqueue');
      queueOp('remove', { reason: 'absorbed_mid_turn', content: 'unrelated' });
    });
    turnEnds();
    await pass(3 * MINUTE);
    expect(w.warned()).toEqual([]);
    queueOp('dequeue');
    user(SECOND_TEXT);
    await pass(MINUTE);
    expect(w.confirmed).toEqual(['second']);
    expect(w.warned()).toEqual([]);
  });

  it('does not clear peer ambiguity when our late enqueue triggers the abandonment drop', async () => {
    // Two textless peers predate this write; one unlocatable remove leaves an
    // unresolved count and one real peer ahead of us. The turn ends just after
    // our write, and OUR enqueue lands past the 20s grace. observe(enqueue)
    // runs dropAbandoned before inserting that enqueue, so a guard that only
    // looks for a maybeOurs item already in the mirror misses the ambiguity.
    const w = worker();
    const at = (offsetMs: number, event: Record<string, unknown>): void =>
      append({ ...event, timestamp: new Date(T0 + offsetMs).toISOString() });
    at(-40_000, { type: 'queue-operation', operation: 'enqueue' });
    at(-39_000, { type: 'queue-operation', operation: 'enqueue' });
    at(-38_000, { type: 'queue-operation', operation: 'remove', reason: 'absorbed_mid_turn', content: 'peer A' });
    user(FIRST);
    await w.send('second', SECOND_TEXT);
    // Explicit event times: turn end at +1s, our textless enqueue at +21s
    // (past the grace, inside the 60s enqueue window), peer dequeue at +22s.
    at(1_000, { type: 'system', subtype: 'turn_duration' });
    at(21_000, { type: 'queue-operation', operation: 'enqueue' });
    at(22_000, { type: 'queue-operation', operation: 'dequeue' });
    // Cross the grace and several 20s recheck beats.
    await pass(60 * SECOND);
    expect(w.warned()).toEqual([]);
    // The peer dequeue already consumed the front slot; our text lands later.
    user(SECOND_TEXT);
    await pass(MINUTE);
    expect(w.confirmed).toEqual(['second']);
    expect(w.warned()).toEqual([]);
  });

  it('still reports at the hold limit when an ambiguous queue never resolves', async () => {
    const w = worker();
    user(FIRST);
    await w.send('second', SECOND_TEXT, () => { queueOp('enqueue'); queueOp('enqueue'); });
    await pass(MINUTE);
    queueOp('remove', { reason: 'absorbed_mid_turn', content: 'unrelated' });
    turnEnds();
    // The send already consumed ~8s and the ambiguity setup another minute, so
    // leave three minutes of headroom before the 30-minute hold ceiling.
    await pass(CLI_QUEUE_HOLD_MAX_MS - 3 * MINUTE);
    expect(w.warned()).toEqual([]);
    await pass(3 * MINUTE);
    expect(w.warned()).toEqual(['second']);
    expect(chains.size()).toBe(0);
  });

  it('is not hidden by the queue of a transcript the CLI has left', async () => {
    const w = worker();
    user(FIRST);
    await w.send('second', SECOND_TEXT, () => queueOp('enqueue'));
    await pass(MINUTE);
    expect(w.warned()).toEqual([]);
    w.pty.claudeJsonlPath = join(root, 'projects', '-work', 'next.jsonl');
    writeFileSync(w.pty.claudeJsonlPath, `${JSON.stringify({ type: 'system', pad: 'x'.repeat(4096) })}\n`);
    await pass(MINUTE);
    expect(w.warned()).toEqual(['second']);
  });

  it('is reported when the turn ended and nothing left the queue', async () => {
    const w = worker();
    user(FIRST);
    await w.send('second', SECOND_TEXT, () => queueOp('enqueue'));
    await pass(MINUTE);
    turnEnds();
    await pass(MINUTE);
    expect(w.warned()).toEqual(['second']);
  });

  it('is reported at the hold limit when the queue never moves', async () => {
    const w = worker();
    user(FIRST);
    await w.send('second', SECOND_TEXT, () => queueOp('enqueue'));
    await pass(CLI_QUEUE_HOLD_MAX_MS - MINUTE);
    expect(w.warned()).toEqual([]);
    await pass(2 * MINUTE);
    expect(w.warned()).toEqual(['second']);
    expect(chains.size()).toBe(0);
  });

  it('is reported on the usual schedule when the screen already explains it', async () => {
    const w = worker();
    w.scope.screen = 'Not logged in · Please run /login';
    user(FIRST);
    await w.send('second', SECOND_TEXT, () => queueOp('enqueue'));
    await pass(45 * SECOND);
    expect(w.warned()).toEqual(['second']);
  });
});

it('searches other project directories less often while the input stays queued', async () => {
  const sibling = join(root, 'projects', '-elsewhere');
  mkdirSync(sibling);
  const moved = join(sibling, 'moved.jsonl');
  const w = worker();
  user(FIRST);
  await w.send('second', SECOND_TEXT, () => queueOp('enqueue'));
  await pass(5 * MINUTE);
  // Recorded under another project: only the wide search can find it.
  appendFileSync(moved, `${JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: SECOND_TEXT } })}\n`);
  await pass(40 * SECOND);
  expect(w.confirmed).toEqual([]);
  await pass(2 * MINUTE);
  expect(w.confirmed).toEqual(['second']);
  expect(w.warned()).toEqual([]);
});

it('leaves no pending check behind when the CLI exits while the input is queued', async () => {
  const w = worker();
  user(FIRST);
  await w.send('second', SECOND_TEXT, () => queueOp('enqueue'));
  await pass(MINUTE);
  expect(chains.size()).toBe(1);
  w.scope.cliSpawnGeneration++;
  await pass(CLI_QUEUE_HOLD_MAX_MS * 2);
  expect(w.warned()).toEqual([]);
  expect(w.confirmed).toEqual([]);
  expect(w.pastes()).toEqual([SECOND_TEXT]);
  expect(chains.size()).toBe(0);
});

it('sees a dequeue record that was half written at the previous look', async () => {
  const w = worker();
  user(FIRST);
  await w.send('second', SECOND_TEXT, () => queueOp('enqueue'));
  const line = `${JSON.stringify({ type: 'queue-operation', operation: 'dequeue', timestamp: new Date().toISOString() })}\n`;
  appendFileSync(transcript, line.slice(0, 40));
  await pass(30 * SECOND);
  appendFileSync(transcript, line.slice(40));
  await pass(MINUTE);
  expect(w.warned()).toEqual(['second']);
});

it('still confirms in band when the enqueue records the text', async () => {
  const w = worker();
  user(FIRST);
  const result = await w.send('second', SECOND_TEXT, () => queueOp('enqueue', { content: SECOND_TEXT }));
  expect(result?.submitted).not.toBe(false);
  expect(chains.size()).toBe(0);
});
