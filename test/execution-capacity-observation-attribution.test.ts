import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { readClaudeCapacityObservationAppend } from '../src/services/claude-capacity-observation.js';
import { appendFileSync, readFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { BridgeTurnQueue, makeFingerprint, normaliseForFingerprint } from '../src/services/bridge-turn-queue.js';
import { TmuxPipeBackend } from '../src/adapters/backend/tmux-pipe-backend.js';
import { eventTimeMs, extractTurnStartText, isMeaningfulUserEvent, isMeaningfulQueuedCommand,
  isMidTurnAbsorbedQueuedCommand, normaliseTranscriptFingerprintCandidateSet, transcriptShowsTurnDurationMarker,
  type TranscriptEvent } from '../src/services/claude-transcript.js';
import { scanJsonlFromOffset } from '../src/services/jsonl-cursor.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const nativeSessionId = 'native-original';
const submittedAtMs = Date.parse('2026-12-10T06:00:00Z');
const contents = [1, 2, 3, 4].map(n => `A shared opening longer than thirty characters\nindependent task ${n}`);
function user(n: number, content = contents[n - 1]!): TranscriptEvent {
  return { type: 'user', uuid: `u${n}`, sessionId: nativeSessionId,
    timestamp: new Date(submittedAtMs + n * 1_000).toISOString(), message: { role: 'user', content } };
}
function answer(n: number, final = true): TranscriptEvent {
  return { type: 'assistant', uuid: `a${n}`, sessionId: nativeSessionId, message: {
    role: 'assistant', content: [{ type: 'text', text: `answer ${n}` }], ...(final ? { stop_reason: 'end_turn' } : {}),
  } };
}
function duration(n: number): TranscriptEvent {
  return { type: 'system', subtype: 'turn_duration', uuid: `d${n}`, sessionId: nativeSessionId };
}
function mark(q: BridgeTurnQueue, n: number, opts: { nativeUserUuid?: string; awaitingLiveFrontier?: boolean } = {}): void {
  q.mark(`om_${n}`, makeFingerprint(contents[n - 1]!), submittedAtMs, normaliseForFingerprint(contents[n - 1]!), undefined,
    { capacityObservation: { nativeSessionId, ...opts } });
}

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'capacity-observation-')); });
afterEach(() => { vi.useRealTimers(); rmSync(dir, { recursive: true, force: true }); });

describe('capacity observation strict queue attribution', () => {
  it('keeps all four candidates through day-long TTL, busy caps and deferred failure; only native completion releases them', () => {
    vi.useFakeTimers(); vi.setSystemTime(submittedAtMs);
    const q = new BridgeTurnQueue();
    for (let n = 1; n <= 4; n++) mark(q, n);
    vi.advanceTimersByTime(24 * 60 * 60 * 1_000);
    expect(q.peekExpired(120_000)).toEqual([]);
    expect(q.pruneExpired(120_000)).toEqual([]);
    for (let n = 1; n <= 4; n++) expect(q.dropPendingTurn(`om_${n}`)).toBeNull();
    for (let n = 1; n <= 4; n++) {
      q.ingest([user(n), answer(n, false)], 'native-original.jsonl');
      expect(q.drainEmittable({ terminalBoundary: true })).toEqual([]);
      q.ingest([duration(n)]);
      expect(q.drainEmittable({ explicitTerminalOnly: true }).map(t => t.turnId)).toEqual([`om_${n}`]);
    }
    expect(q.peek()).toEqual([]);
  });

  it('matches whole content past a common prefix and uses actual native consumption order', () => {
    const q = new BridgeTurnQueue(); mark(q, 1); mark(q, 2);
    q.ingest([user(2), answer(2), duration(2)]);
    expect(q.drainEmittable({ explicitTerminalOnly: true }).map(t => t.turnId)).toEqual(['om_2']);
    expect(q.peek().map(t => [t.turnId, t.started])).toEqual([['om_1', false]]);
  });

  it('unwraps one validated paste shell and attributes the whole input', () => {
    const q = new BridgeTurnQueue(); mark(q, 1);
    q.ingest([user(1, `<pasted_content id="a">\n${contents[0]}\n</pasted_content id="a">`), answer(1), duration(1)]);
    expect(q.drainEmittable({ explicitTerminalOnly: true })[0]).toMatchObject({
      turnId: 'om_1', exactContentMatch: true, fullContentMatch: true,
    });
  });

  for (const [name, mutate] of [
    ['shared prefix with different ending', () => user(1, `${contents[0]} different suffix`)],
    ['mismatched paste shell', () => user(1, `<pasted_content id="a">\n${contents[0]}\n</pasted_content id="b">`)],
    ['residue-only equality', () => user(1, contents[0]!.replace('\n', '\\\n'))],
    ['different native session', () => ({ ...user(1), sessionId: 'sibling' })],
    ['different native UUID', () => ({ ...user(1), uuid: 'another-user' })],
  ] as const) it(`fails closed for ${name}, including later assistant/terminal batches`, () => {
    const q = new BridgeTurnQueue(); mark(q, 1, { nativeUserUuid: 'u1' });
    expect(() => q.ingest([mutate()])).toThrow(/attribution is ambiguous/);
    expect(() => q.ingest([answer(1), duration(1)])).toThrow(/attribution is ambiguous/);
    expect(q.peek()).toHaveLength(1);
    expect(q.peek()[0]!.started).toBe(false);
    expect(q.drainEmittable({ terminalBoundary: true, releaseHeldTerminals: true })).toEqual([]);
  });

  it('does not let identical pending inputs choose their owner by FIFO', () => {
    const q = new BridgeTurnQueue(); mark(q, 1);
    q.mark('duplicate', makeFingerprint(contents[0]!), submittedAtMs, normaliseForFingerprint(contents[0]!), undefined,
      { capacityObservation: { nativeSessionId } });
    expect(() => q.ingest([user(1)])).toThrow(/attribution is ambiguous/);
    expect(q.peek().every(t => !t.started)).toBe(true);
  });

  it('retains a silent proven input until the next exact native input provides a real boundary', () => {
    const q = new BridgeTurnQueue(); mark(q, 1); mark(q, 2);
    q.ingest([user(1), user(2)]);
    expect(q.drainEmittable({ explicitTerminalOnly: true }).map(t => t.turnId)).toEqual(['om_1']);
    expect(q.takeDroppedNeedingJournalClear()).toEqual([]);
    expect(q.peek()[0]).toMatchObject({ turnId: 'om_2', started: true });
  });

  it('binds a mid-turn absorbed queued command by exact content and preserves its host terminal semantics', () => {
    const q = new BridgeTurnQueue(); mark(q, 1); mark(q, 2);
    q.ingest([user(1), answer(1, false), { type: 'attachment', uuid: 'u2', sessionId: nativeSessionId, renderedRole: 'system',
      attachment: { type: 'queued_command', commandMode: 'prompt', prompt: contents[1] } } as TranscriptEvent]);
    expect(q.peek().find(t => t.turnId === 'om_2')).toMatchObject({ started: true, absorbedIntoTurnId: 'om_1', exactContentMatch: true });
    expect(q.drainEmittable({ terminalBoundary: true })).toEqual([]);
    q.ingest([duration(1)]);
    expect(q.drainEmittable({ explicitTerminalOnly: true }).map(t => t.turnId)).toEqual(['om_1', 'om_2']);
  });

  it('leaves ordinary speculative marks expirable and detaches observer candidates only on close', () => {
    const q = new BridgeTurnQueue(); mark(q, 1);
    q.mark('speculative', 'ordinary', submittedAtMs, 'ordinary');
    expect(q.pruneExpired(120_000, submittedAtMs + 24 * 60 * 60 * 1_000).map(t => t.turnId)).toEqual(['speculative']);
    expect(q.clearPending().map(t => t.turnId)).toEqual(['om_1']);
    expect(q.peek()).toEqual([]);
  });

  for (const [name, event] of [
    ['user follow-up', () => user(2)],
    ['mid-turn absorbed queued command', () => ({ type: 'attachment', uuid: 'u2', sessionId: nativeSessionId, renderedRole: 'system',
      attachment: { type: 'queued_command', commandMode: 'prompt', prompt: contents[1] } } as TranscriptEvent)],
  ] as const) it(`attributes an ordinary ${name} after every capacity input has started`, () => {
    const q = new BridgeTurnQueue(); mark(q, 1);
    q.ingest([user(1), answer(1, false)]);
    q.mark('ordinary', makeFingerprint(contents[1]!), submittedAtMs, normaliseForFingerprint(contents[1]!));
    expect(() => q.ingest([event()])).not.toThrow();
    const ordinary = q.peek().find(turn => turn.turnId === 'ordinary');
    expect(ordinary).toMatchObject({ started: true, exactContentMatch: true });
    expect(() => q.validateCapacityObservationEvents([])).not.toThrow();
    if (name === 'mid-turn absorbed queued command') {
      expect(ordinary).toMatchObject({ absorbedIntoTurnId: 'om_1' });
      q.ingest([answer(2), duration(1)]);
      expect(q.drainEmittable({ explicitTerminalOnly: true }).map(turn => turn.turnId)).toEqual(['om_1', 'ordinary']);
    }
  });
});

function fixture(events: TranscriptEvent[], proven: number[] = [1]) {
  const path = join(dir, `${nativeSessionId}.jsonl`);
  const lines = events.map(e => `${JSON.stringify(e)}\n`);
  writeFileSync(path, lines.join(''));
  const offsets = lines.map((_, n) => Buffer.byteLength(lines.slice(0, n).join('')));
  const frontier = statSync(path).size;
  const file = statSync(path);
  const frozen = { path, frontier, fileIdentity: JSON.stringify([file.dev, file.ino]),
    prefixHash: createHash('sha256').update(lines.join('')).digest('hex') };
  const inputs = contents.map((content, index) => {
    const n = index + 1;
    const eventIndex = events.findIndex(e => e.uuid === `u${n}`);
    return { turnId: `om_${n}`, content, submittedAtMs,
      ...(proven.includes(n) ? { nativeUserProof: { uuid: `u${n}`, timestampMs: eventTimeMs(events[eventIndex]!)!,
        transcriptOffset: offsets[eventIndex]! } } : {}) };
  });
  const backend = Object.assign(Object.create(TmuxPipeBackend.prototype), { getChildPid: () => 100, write: vi.fn() });
  const target = { backendType: 'tmux', sessionName: 'bmx-session-', socketName: 'botmux' };
  const scope = {
    lastInitConfig: { sessionId: 'session-original', backendType: 'tmux', prompt: '', resume: true,
      cliId: 'claude-code', cliSessionId: nativeSessionId, persistentBackendTarget: target,
      executionCapacityObservation: { identity: { backend: 'tmux', physicalId: '123:456', nativeSessionId, proof: 'process_start' },
        target, observationInputs: inputs, observationTranscript: frozen } },
    backend, bridgeJsonlPath: path, bridgeDataDir: dir, bridgeQueue: new BridgeTurnQueue(), bridgeOffset: 0,
    bridgeBaselineDone: false, cliTranscriptEverExisted: false, pendingMessages: [],
    findCliProcess: vi.fn(() => ({ pid: 123, matchedByComm: true })), readProcessStartIdentity: vi.fn(() => '456'),
    readClaudeLiveSessionId: vi.fn(() => nativeSessionId),
    basename, statSync, scanJsonlFromOffset, normaliseForFingerprint, makeFingerprint, eventTimeMs, extractTurnStartText,
    isMeaningfulUserEvent, isMeaningfulQueuedCommand, isMidTurnAbsorbedQueuedCommand, normaliseTranscriptFingerprintCandidateSet,
    transcriptShowsTurnDurationMarker, restoreScheduledTaskAnchorsOnce: vi.fn(), scanRestartInterruption: vi.fn(),
    tryRestoreInterruptedBridgeTurns: vi.fn(() => false), bridgeMarkPendingTurn: vi.fn(), log: vi.fn(),
  };
  return { path, inputs, frontier, scope, restore: loadWorkerFunction<() => boolean>('tryRestoreCapacityObservationInputs', scope),
    baseline: loadWorkerFunction<() => void>('bridgeAbsorbBaseline', scope) };
}

describe('worker restores frozen attribution without replaying input', () => {
  it('restores four candidates with a completed historical first and a working second, then consumes the two later events', () => {
    const f = fixture([user(1), answer(1), duration(1), user(2), answer(2, false)], [1, 2]);
    f.baseline();
    expect(f.scope.bridgeBaselineDone).toBe(true);
    expect(f.scope.bridgeOffset).toBe(f.frontier);
    expect(f.scope.pendingMessages).toEqual([]);
    expect(f.scope.backend.write).not.toHaveBeenCalled();
    expect(f.scope.bridgeMarkPendingTurn).not.toHaveBeenCalled();
    expect(f.scope.tryRestoreInterruptedBridgeTurns).not.toHaveBeenCalled();
    expect(f.scope.bridgeQueue.peek().map(t => [t.turnId, t.started])).toEqual([
      ['om_1', true], ['om_2', true], ['om_3', false], ['om_4', false],
    ]);
    expect(f.scope.bridgeQueue.drainEmittable({ explicitTerminalOnly: true }).map(t => t.turnId)).toEqual(['om_1']);
    expect(f.scope.bridgeQueue.drainEmittable({ terminalBoundary: true })).toEqual([]);
    expect(f.scope.bridgeQueue.pruneExpired(120_000, submittedAtMs + 24 * 60 * 60 * 1_000)).toEqual([]);
    const live = [duration(2), user(3), answer(3), duration(3), user(4), answer(4), duration(4)];
    appendFileSync(f.path, live.map(e => `${JSON.stringify(e)}\n`).join(''));
    const appended: TranscriptEvent[] = [];
    scanJsonlFromOffset(f.path, f.scope.bridgeOffset, { onLine: line => appended.push(JSON.parse(line)) });
    f.scope.bridgeQueue.ingest(appended, f.path);
    expect(f.scope.bridgeQueue.drainEmittable({ explicitTerminalOnly: true }).map(t => t.turnId)).toEqual(['om_2', 'om_3', 'om_4']);
    expect(f.scope.bridgeQueue.peek()).toEqual([]);
  });

  it('skips complete unrelated historical windows without copying their terminals to owners', () => {
    const f = fixture([user(1), answer(1), duration(1), user(2), answer(2), duration(2),
      user(3), answer(3), duration(3), user(4), answer(4), duration(4)], [1, 2]);
    expect(f.restore()).toBe(true);
    expect(f.scope.bridgeQueue.drainEmittable({ explicitTerminalOnly: true }).map(t => t.turnId)).toEqual(['om_1', 'om_2']);
    expect(f.scope.bridgeQueue.peek().map(t => [t.turnId, t.started])).toEqual([['om_3', false], ['om_4', false]]);
    expect(f.scope.backend.write).not.toHaveBeenCalled();
  });

  for (const [name, tail] of [
    ['unfinished foreign input', [user(2), answer(2, false)]],
    ['foreign duration without final', [user(2), duration(2)]],
    ['headless assistant after duration', [answer(2), duration(2)]],
    ['foreign second start before duration', [user(2), answer(2), user(3), answer(3), duration(3)]],
    ['foreign stop hook reopened before duration', [user(2), answer(2), answer(3, false), duration(2)]],
  ] as const) it(`refuses ${name} before restoring any mark`, () => {
    const f = fixture([user(1), answer(1), duration(1), ...tail], [1]);
    expect(f.restore).toThrow(/attribution proof changed/);
    expect(f.scope.bridgeQueue.peek()).toEqual([]);
  });

  it('baselines no-proof candidates after old identical content instead of stealing historical events', () => {
    const f = fixture([user(1), answer(1), duration(1)], []);
    expect(f.restore()).toBe(true);
    expect(f.scope.bridgeQueue.peek().every(t => !t.started)).toBe(true);
    const newEvent = { ...user(1), uuid: 'fresh-u1' };
    f.scope.bridgeQueue.ingest([newEvent]);
    expect(f.scope.bridgeQueue.peek()[0]).toMatchObject({ turnId: 'om_1', started: true, exactContentMatch: true });
  });

  it('preserves an active owned turn through its delivered background-task notification', () => {
    const notice: TranscriptEvent = { type: 'attachment', uuid: 'notice', sessionId: nativeSessionId,
      attachment: { type: 'queued_command', commandMode: 'task-notification',
        prompt: '<task-notification><task-id>task-owned</task-id><status>completed</status><summary>done</summary></task-notification>' } };
    const f = fixture([user(1), answer(1, false), notice], [1]);
    expect(f.restore()).toBe(true);
    expect(f.scope.bridgeQueue.peek()[0]).toMatchObject({ turnId: 'om_1', started: true });
    expect(f.scope.bridgeQueue.drainEmittable({ explicitTerminalOnly: true })).toEqual([]);
    f.scope.bridgeQueue.ingest([answer(2), duration(2)]);
    expect(f.scope.bridgeQueue.drainEmittable({ explicitTerminalOnly: true }).map(t => t.turnId)).toEqual(['om_1']);
    const ended = fixture([user(1), answer(1), notice], [1]);
    expect(ended.restore).toThrow(/attribution proof changed/);
    expect(ended.scope.bridgeQueue.peek()).toEqual([]);
  });

  it('quarantines historical task wakes whose boundary cannot be proved by an owned human window', () => {
    const f = fixture([user(1), { type: 'user', uuid: 'background', isMeta: true, message: { role: 'user', content: '<task-notification>done</task-notification>' } }, answer(1)]);
    expect(f.restore).toThrow(/attribution proof changed/);
    expect(f.scope.bridgeQueue.peek()).toEqual([]);
  });

  for (const [name, mutate] of [
    ['wrong UUID', (f: ReturnType<typeof fixture>) => { f.inputs[0]!.nativeUserProof!.uuid = 'missing'; }],
    ['wrong timestamp', (f: ReturnType<typeof fixture>) => { f.inputs[0]!.nativeUserProof!.timestampMs++; }],
    ['wrong byte offset', (f: ReturnType<typeof fixture>) => { f.inputs[0]!.nativeUserProof!.transcriptOffset++; }],
    ['different whole content', (f: ReturnType<typeof fixture>) => { f.inputs[0]!.content += ' suffix'; }],
    ['different path', (f: ReturnType<typeof fixture>) => { f.scope.bridgeJsonlPath = join(dir, 'sibling.jsonl'); }],
    ['truncated file', (f: ReturnType<typeof fixture>) => { writeFileSync(f.path, ''); }],
    ['process replaced before scan', (f: ReturnType<typeof fixture>) => { f.scope.readProcessStartIdentity.mockReturnValue('457'); }],
    ['process replaced after scan', (f: ReturnType<typeof fixture>) => { f.scope.readProcessStartIdentity.mockReturnValueOnce('456').mockReturnValueOnce('456').mockReturnValue('457'); }],
  ] as const) it(`refuses ${name} before any mark is restored`, () => {
    const f = fixture([user(1), answer(1)]); mutate(f);
    expect(f.restore).toThrow();
    expect(f.scope.bridgeQueue.peek()).toEqual([]);
    expect(f.scope.bridgeOffset).toBe(0);
    expect(f.scope.backend.write).not.toHaveBeenCalled();
  });

  it('refuses an unknown extra human event and ambiguous duplicate proof before modifying the queue', () => {
    const f = fixture([user(1), user(2)]);
    expect(f.restore).toThrow(/attribution proof changed/);
    expect(f.scope.bridgeQueue.peek()).toEqual([]);
    f.inputs[1]!.nativeUserProof = f.inputs[0]!.nativeUserProof;
    expect(f.restore).toThrow(/attribution proof changed/);
    expect(f.scope.bridgeQueue.peek()).toEqual([]);
  });
  it('commits an append cursor only after validation accepts the whole batch', () => {
    const f = fixture([user(1)], [1]);
    const proof = f.scope.lastInitConfig.executionCapacityObservation.observationTranscript;
    appendFileSync(f.path, `${JSON.stringify(user(2))}\n`);
    let reject = true;
    const validate = () => {
      if (!reject) return;
      reject = false;
      throw new Error('injected validation failure');
    };
    expect(() => readClaudeCapacityObservationAppend(proof, f.frontier, validate)).toThrow('injected validation failure');
    const retried = readClaudeCapacityObservationAppend(proof, f.frontier, validate);
    expect(retried.events).toEqual([user(2)]);
    appendFileSync(f.path, `${JSON.stringify(answer(2))}\n`);
    expect(readClaudeCapacityObservationAppend(proof, retried.newOffset).events).toEqual([answer(2)]);
  });

  it('bridge ingest retries the same offset when observation validation rejects a batch', () => {
    const f = fixture([user(1)], [1]);
    appendFileSync(f.path, `${JSON.stringify(user(2))}\n`);
    mark(f.scope.bridgeQueue, 2);
    Object.assign(f.scope, {
      bridgeBaselineDone: true,
      bridgeOffset: f.frontier,
      BRIDGE_PENDING_TURN_TTL_MS: 120_000,
      bridgeFingerprintScanLastMs: new Map(), bridgeFingerprintLastFullScanMs: new Map(), bridgeFingerprintLastAbstain: new Map(),
      bridgeNativeAttributionScope: () => undefined,
      noteFoldReadOffsets: () => {}, updateProvisionalExitWatch: () => {}, observeClaudeBackgroundTasks: () => {},
      modelRequestClock: { observe: () => {} }, maybeEmitStructuredRateLimit: () => {}, maybeFailWorkflowOnGoalAbort: () => {},
      observeModelFallbackEvents: () => {}, observeCurrentCliRecap: () => undefined,
      claudeTranscriptTurnEnd: { observe: () => {}, endedForMs: () => undefined }, emitReadyTurns: () => {},
      reportUnconsumedBridgeAttribution: () => {}, drainSecondaryPaths: () => {}, bridgeProbeOpenSessionIds: () => {},
      maybeFollowSessionRotationViaPid: () => 'unavailable', maybeSwitchBridgeJsonl: () => false, shouldRunQuietRotation: () => false,
      send: vi.fn(),
    });
    const queue = f.scope.bridgeQueue;
    const validate = queue.validateCapacityObservationEvents.bind(queue);
    let reject = true;
    queue.validateCapacityObservationEvents = events => {
      if (reject) {
        reject = false;
        throw new Error('injected worker validation failure');
      }
      validate(events);
    };
    const ingest = loadWorkerFunction<() => void>('bridgeIngest', f.scope);
    expect(ingest).toThrow('injected worker validation failure');
    expect(f.scope.bridgeOffset).toBe(f.frontier);
    expect(ingest).not.toThrow();
    expect(f.scope.bridgeOffset).toBe(statSync(f.path).size);
    expect(queue.peek().find(turn => turn.turnId === 'om_2')).toMatchObject({ started: true, exactContentMatch: true });
  });

  it('rejects same-inode edits to the previously consumed owner between append batches', () => {
    const f = fixture([user(1), answer(1), duration(1)], [1]);
    expect(f.restore()).toBe(true);
    const proof = f.scope.lastInitConfig.executionCapacityObservation.observationTranscript;
    const line = (event: TranscriptEvent) => JSON.stringify(event) + '\n';
    appendFileSync(f.path, line(user(2)));
    const batch = readClaudeCapacityObservationAppend(proof, f.frontier);
    expect(batch.events).toEqual([user(2)]);
    const original = readFileSync(f.path, 'utf8');
    const edited = original.replace('independent task 2', 'independent task X');
    expect(edited).not.toEqual(original);
    writeFileSync(f.path, edited + line(answer(2)) + line(duration(2)));
    expect(() => readClaudeCapacityObservationAppend(proof, batch.newOffset)).toThrow(/proof changed/);
    writeFileSync(f.path, original + line(answer(2)));
    expect(readClaudeCapacityObservationAppend(proof, batch.newOffset).events).toEqual([answer(2)]);
  });

});
