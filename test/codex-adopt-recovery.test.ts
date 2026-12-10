import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexBridgeQueue, CodexMidTurnReplyCollector, pruneExpiredPreStartHeadsAndEmit, selectStaleRestoredJournalTurns, type CodexPendingTurn } from '../src/services/codex-bridge-queue.js';
import { splitCodexEventsByCutoff, type CodexBridgeEvent } from '../src/services/codex-transcript.js';
import { checkpointCodexAdoptTurns, restoreCodexAdoptTurns } from '../src/services/codex-adopt-recovery.js';
import { readBridgeTurnJournal } from '../src/services/bridge-turn-journal.js';
import { createHash } from 'node:crypto';

let dir: string;
let path: string;
const rollout = '/project/rollout.jsonl';
const event = (kind: CodexBridgeEvent['kind'], timestampMs: number, text = ''): CodexBridgeEvent =>
  ({ kind, timestampMs, text, uuid: `${kind}-${timestampMs}` });
const start = event('user', 10_000, 'Continue the task');
const final = event('assistant_final', 30_000, 'Finished');
const events = [start, event('cot', 11_000), event('cot', 21_000), final];

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'codex-adopt-recovery-')); path = join(dir, 'journal.json'); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('checkpoints exact native input proof only after a real user attribution and when opted in', () => {
  const queue = new CodexBridgeQueue(() => 10_000);
  queue.mark('om_original', start.text, 10_000);
  checkpointCodexAdoptTurns(path, rollout, queue, 0, true);
  expect(readBridgeTurnJournal(path)[0]?.nativeUserProof).toBeUndefined();
  queue.ingest([start]);
  checkpointCodexAdoptTurns(path, rollout, queue, 0, true);
  expect(readBridgeTurnJournal(path)[0]?.nativeUserProof).toEqual({ uuid: start.uuid,
    hash: createHash('sha256').update(start.text).digest('hex'), timestampMs: start.timestampMs, trajectoryOffset: 0 });
  queue.ingest([final]);
  checkpointCodexAdoptTurns(path, rollout, queue, 999, true);
  checkpointCodexAdoptTurns(path, rollout, queue, 1_999, true);
  expect(readBridgeTurnJournal(path)[0]?.nativeUserProof?.trajectoryOffset).toBe(0);
  checkpointCodexAdoptTurns(path, rollout, queue);
  expect(readBridgeTurnJournal(path)[0]?.nativeUserProof).toBeUndefined();
});

function checkpoint(
  dispatchAttempt?: number,
  linkRefMode?: 'observe' | 'enabled',
) {
  const queue = new CodexBridgeQueue(() => 10_000);
  queue.setLocalTurns(true, 10_000);
  queue.mark('om_original', start.text, 10_000, dispatchAttempt, undefined, linkRefMode);
  queue.ingest([start]);
  checkpointCodexAdoptTurns(path, rollout, queue);
  return queue;
}

function restore(input: readonly CodexBridgeEvent[], now = 20_000, file = rollout) {
  const queue = new CodexBridgeQueue(() => now);
  queue.setLocalTurns(true, now);
  const result = restoreCodexAdoptTurns(path, file, queue, input, now - 5_000, now);
  queue.absorb(result.history);
  queue.ingest(result.live);
  return { queue, ...result };
}

describe('adopted Codex turn recovery', () => {
  it('persists the mark-time rollout offset and never advances it on later checkpoints', () => {
    const queue = new CodexBridgeQueue(() => 10_000);
    queue.mark('om_original', start.text, 10_000, undefined, {
      jsonlPath: rollout,
      offsetAtMark: 1_234,
    });
    checkpointCodexAdoptTurns(path, rollout, queue, 9_999);
    expect(readBridgeTurnJournal(path)).toMatchObject([{ turnId: 'om_original', offsetAtMark: 1_234 }]);

    checkpointCodexAdoptTurns(path, rollout, queue, 19_999);
    expect(readBridgeTurnJournal(path)).toMatchObject([{ turnId: 'om_original', offsetAtMark: 1_234 }]);
  });

  it('keeps progress and the eventual final attached to the original message across restart', () => {
    checkpoint();
    const { queue, live, restored } = restore(events.slice(0, 3));
    expect(restored).toBe(1);
    expect(live.filter(e => e.kind === 'cot').map(e => e.timestampMs)).toEqual([21_000]);
    expect(queue.hasBlockingTurn()).toBe(true);
    expect(queue.drainEmittable()).toEqual([]);
    queue.ingest([final]);
    expect(queue.drainEmittable()).toMatchObject([{ turnId: 'om_original', finalText: 'Finished' }]);
    checkpointCodexAdoptTurns(path, rollout, queue);
    expect(readBridgeTurnJournal(path)).toEqual([]);
    expect(restore(events, 40_000).queue.drainEmittable()).toEqual([]);
  });

  it('restores the admission-frozen LinkRef mode with the exact pending turn', () => {
    checkpoint(undefined, 'enabled');
    expect(readBridgeTurnJournal(path)).toMatchObject([
      { turnId: 'om_original', linkRefMode: 'enabled' },
    ]);
    const { queue } = restore(events, 40_000);
    expect(queue.drainEmittable()).toMatchObject([
      { turnId: 'om_original', finalText: 'Finished', linkRefMode: 'enabled' },
    ]);
  });

  it('recovers a final produced while the daemon was offline', () => {
    checkpoint();
    expect(restore(events, 40_000).queue.drainEmittable())
      .toMatchObject([{ turnId: 'om_original', finalText: 'Finished' }]);
  });

  it('does not replay earlier completed turns', () => {
    checkpoint();
    const old = [event('user', 1_000, 'Old task'), event('assistant_final', 2_000, 'Old answer')];
    expect(restore([...old, ...events]).queue.drainEmittable())
      .toMatchObject([{ turnId: 'om_original', finalText: 'Finished' }]);
  });

  it('restores an older turn before a new input marked ahead of the first attach', () => {
    checkpoint();
    const queue = new CodexBridgeQueue(() => 20_000);
    queue.mark('om_new', 'New input', 20_000);
    const current = queue.peek()[0];
    const result = restoreCodexAdoptTurns(path, rollout, queue, events, 20_000, 20_000);
    expect(result.restored).toBe(1);
    expect(queue.peek().map(t => t.turnId)).toEqual(['om_original', 'om_new']);
    expect(queue.peek()[0]).toMatchObject({ turnId: 'om_original', restoredFromJournal: true });
    expect(queue.peek()[1]).toBe(current);
    expect(current.restoredFromJournal).toBeUndefined();
    queue.absorb(result.history);
    queue.ingest(result.live);
    expect(queue.drainEmittable()).toMatchObject([{ turnId: 'om_original', finalText: 'Finished' }]);
    queue.ingest([event('user', 31_000, 'New input'), event('assistant_final', 32_000, 'New answer')]);
    expect(queue.drainEmittable()).toMatchObject([{ turnId: 'om_new', finalText: 'New answer' }]);
  });

  it('lets genuine steering retire the restored turn without losing the new attribution', () => {
    checkpoint();
    const queue = new CodexBridgeQueue(() => 20_000);
    queue.mark('om_new', 'New input', 20_000);
    const result = restoreCodexAdoptTurns(path, rollout, queue,
      [start, event('user', 21_000, 'New input'), final], 20_000, 20_000);
    queue.absorb(result.history);
    queue.ingest(result.live);
    expect(queue.drainEmittable()).toMatchObject([{ turnId: 'om_new', finalText: 'Finished' }]);
  });

  it('resumes live replies for a restored same-turn steer after its host is gone', () => {
    const native = { sourceTurnId: 'native-steer', sourceSessionId: 's' } as const;
    const user = (text: string, timestampMs: number): CodexBridgeEvent => ({
      ...native, uuid: `user-${text}`, sourceMessageId: `message-${text}`, timestampMs, kind: 'user', text,
    });
    const beforeRestart = new CodexBridgeQueue(() => 10_000);
    beforeRestart.mark('om_host', 'main task', 10_000);
    beforeRestart.mark('om_followup', 'question', 10_000);
    beforeRestart.ingest([user('main task', 10_000), user('question', 11_000)]);
    checkpointCodexAdoptTurns(path, rollout, beforeRestart);
    expect(readBridgeTurnJournal(path)).toMatchObject([{
      turnId: 'om_followup', mergedExecution: { sourceTurnId: 'native-steer', supersededTurnIds: ['om_host'] },
    }]);

    const { queue } = restore([], 20_000);
    const collectors = new WeakMap<CodexPendingTurn, CodexMidTurnReplyCollector>();
    const replies: string[] = [];
    queue.setMidTurnReplyObserver((ev, turn) => {
      let collector = collectors.get(turn);
      if (!collector) collectors.set(turn, collector = new CodexMidTurnReplyCollector(turn));
      const reply = collector.feed(ev);
      if (reply) replies.push(`${reply.answersSteer ? 'steer answer' : 'progress'}: ${reply.text}`);
    });
    queue.ingest([
      user('question', 11_000),
      { ...native, uuid: `${rollout}:200`, timestampMs: 20_000, kind: 'cot', text: '', cotEntries: [], assistantMessage: 'answer' },
      { ...native, uuid: `${rollout}:300`, timestampMs: 21_000, kind: 'cot', text: '', cotEntries: [], toolCallBoundary: true },
    ]);
    expect(replies).toEqual(['steer answer: answer']);
  });

  it.each([
    ['new', true],
    ['missing', false],
  ])('disarms a restored steer with %s native execution proof', (_proof, withNativeProof) => {
    const native = { sourceTurnId: 'native-old', sourceSessionId: 's' } as const;
    const user = (text: string, timestampMs: number): CodexBridgeEvent => ({
      ...native, uuid: `user-${text}`, sourceMessageId: `message-${text}`, timestampMs, kind: 'user', text,
    });
    const beforeRestart = new CodexBridgeQueue(() => 10_000);
    beforeRestart.mark('om_host', 'main task', 10_000);
    beforeRestart.mark('om_followup', 'question', 10_000);
    beforeRestart.ingest([user('main task', 10_000), user('question', 11_000)]);
    checkpointCodexAdoptTurns(path, rollout, beforeRestart);

    const { queue } = restore([], 20_000);
    const collectors = new WeakMap<CodexPendingTurn, CodexMidTurnReplyCollector>();
    const replies: string[] = [];
    queue.setMidTurnReplyObserver((ev, turn) => {
      let collector = collectors.get(turn);
      if (!collector) collectors.set(turn, collector = new CodexMidTurnReplyCollector(turn));
      const reply = collector.feed(ev);
      if (reply) replies.push(`${reply.answersSteer ? 'steer answer' : 'progress'}: ${reply.text}`);
    });
    const rebound = withNativeProof ? { sourceTurnId: 'native-new', sourceSessionId: 's' } as const : {};
    queue.ingest([
      { ...rebound, uuid: 'user-new-proof', sourceMessageId: 'message-new-proof', timestampMs: 20_000, kind: 'user', text: 'question' },
      { ...rebound, uuid: `${rollout}:200`, timestampMs: 21_000, kind: 'cot', text: '', cotEntries: [], assistantMessage: 'ordinary interim narration' },
      { ...rebound, uuid: `${rollout}:300`, timestampMs: 22_000, kind: 'cot', text: '', cotEntries: [], toolCallBoundary: true },
    ]);
    // Disarmed: what it says is the turn's progress, not a steer answer.
    expect(replies).toEqual(['progress: ordinary interim narration']);
  });

  it('keeps this generation as the owner of an already marked message', () => {
    checkpoint();
    const queue = new CodexBridgeQueue(() => 20_000);
    queue.mark('om_original', start.text, 20_000, 2);
    const current = queue.peek()[0];
    expect(restoreCodexAdoptTurns(path, rollout, queue, events, 20_000, 20_000).restored).toBe(0);
    expect(queue.peek()).toEqual([current]);
    expect(queue.peek()[0]).toBe(current);
  });

  it('does not steal durable deliveries from their recovery owner', () => {
    checkpoint(1);
    expect(readBridgeTurnJournal(path)).toEqual([]);
  });

  it.each(['other rollout', 'expired', 'future'])('rejects a %s checkpoint', reason => {
    checkpoint();
    const now = reason === 'expired' ? 100_000_000 : reason === 'future' ? 1_000 : 20_000;
    const { restored } = restore([], now, reason === 'other rollout' ? '/other/rollout.jsonl' : rollout);
    expect(restored).toBe(0);
  });

  it('clears a retired turn when a real terminal input supersedes it', () => {
    const queue = checkpoint();
    queue.ingest([event('user', 12_000, 'Typed in terminal')]);
    checkpointCodexAdoptTurns(path, rollout, queue);
    expect(readBridgeTurnJournal(path)).toEqual([]);
  });

  it('keeps cancellation terminal and releases the restored turn', () => {
    checkpoint();
    const { queue } = restore([start, event('turn_aborted', 21_000)]);
    expect(queue.hasBlockingTurn()).toBe(false);
    expect(queue.drainEmittable()).toMatchObject([{ turnId: 'om_original', finalText: '', terminalStatus: 'ambiguous' }]);
  });

  it('recovers managed non-adopt turn across daemon restart when model finishes later', () => {
    const q1 = new CodexBridgeQueue(() => 10_000);
    q1.mark('om_pi_task', start.text, 10_000);
    q1.ingest([start]);
    checkpointCodexAdoptTurns(path, rollout, q1);
    expect(readBridgeTurnJournal(path)).toHaveLength(1);

    // Daemon restarts: new worker attaches with clean queue and non-adopt mode
    const q2 = new CodexBridgeQueue(() => 20_000);
    const result = restoreCodexAdoptTurns(path, rollout, q2, [start], 20_000 - 5_000, 20_000);
    expect(result.restored).toBe(1);
    q2.absorb(result.history);
    q2.ingest(result.live);
    expect(q2.hasBlockingTurn()).toBe(true);
    expect(q2.drainEmittable()).toEqual([]);

    // Pi CLI finishes later (e.g. 60 minutes later) and emits assistant_final
    const laterFinal = event('assistant_final', 60_000, 'Pi output result');
    q2.ingest([laterFinal]);
    expect(q2.drainEmittable()).toMatchObject([{ turnId: 'om_pi_task', finalText: 'Pi output result' }]);
    checkpointCodexAdoptTurns(path, rollout, q2);
    expect(readBridgeTurnJournal(path)).toEqual([]);
  });

  it('recovers managed non-adopt turn across daemon restart when model finished while offline', () => {
    const q1 = new CodexBridgeQueue(() => 10_000);
    q1.mark('om_pi_task', start.text, 10_000);
    q1.ingest([start]);
    checkpointCodexAdoptTurns(path, rollout, q1);

    // Daemon restarts: model already finished while daemon was offline
    const q2 = new CodexBridgeQueue(() => 40_000);
    const offlineFinal = event('assistant_final', 35_000, 'Pi offline output');
    const result = restoreCodexAdoptTurns(path, rollout, q2, [start, offlineFinal], 40_000 - 5_000, 40_000);
    expect(result.restored).toBe(1);
    q2.absorb(result.history);
    q2.ingest(result.live);
    expect(q2.drainEmittable()).toMatchObject([{ turnId: 'om_pi_task', finalText: 'Pi offline output' }]);
    checkpointCodexAdoptTurns(path, rollout, q2);
    expect(readBridgeTurnJournal(path)).toEqual([]);
  });

  it('documents why wall-clock Date.now() drainers (like Cursor) cannot use timestamp cutoff replay', () => {
    // When a drainer lacks real event timestamps and stamps Date.now(),
    // all replayed events exceed minMarkTime - 5s, putting everything into live.
    // This verifies why worker explicitly guards cutoff recovery with !structuredBridgeIs('cursor').
    const now = 50_000;
    const wallClockEvents = [
      event('user', now, 'historical prompt'),
      event('assistant_final', now, 'historical answer'),
    ];
    const cutoff = 20_000 - 5_000;
    const { history, live } = splitCodexEventsByCutoff(wallClockEvents, cutoff);
    expect(history).toHaveLength(0);
    expect(live).toHaveLength(2);
  });
});

describe('adopted Codex recovery around a passed mark', () => {
  const typo = '/cleat';
  const ask = 'https://example.feishu.cn/wiki/AAA 看看压缩包能不能下载';
  const adoptQueue = (now: number) => {
    const queue = new CodexBridgeQueue(() => now);
    queue.setLocalTurns(true, 9_000);
    queue.setWholeInputPassing(true);
    return queue;
  };

  it('restores a passed mark so its own late record still revives the original input', () => {
    const queue = adoptQueue(12_000);
    queue.mark('om_typo', typo, 10_000);
    // Equal timestamps must not let the drainage-reordered journal reverse FIFO.
    queue.mark('om_ask', ask, 10_000);
    queue.ingest([event('user', 11_000, ask)]);
    expect(queue.peek().find(turn => turn.turnId === 'om_typo')?.passedBySuccessor).toBe(true);
    checkpointCodexAdoptTurns(path, rollout, queue, 500);
    const journal = readBridgeTurnJournal(path);
    expect(journal).toHaveLength(2);
    expect(journal.find(entry => entry.turnId === 'om_typo')).toMatchObject(
      { passedBySuccessor: { replayFloorMs: 11_000 }, offsetAtMark: 500 });
    expect(journal.find(entry => entry.turnId === 'om_ask')).toMatchObject({ offsetAtMark: 500 });

    const restored = adoptQueue(25_000);
    const recovery = restoreCodexAdoptTurns(path, rollout, restored, [
      event('user', 11_000, ask), event('assistant_final', 12_000, 'answer B'),
      event('user', 21_000, typo), event('assistant_final', 22_000, 'late answer A'),
    ], 15_000, 25_000);
    expect(recovery.restored).toBe(2);
    expect(restored.peek().map(turn => turn.turnId)).toEqual(['om_typo', 'om_ask']);
    expect(restored.peek().find(turn => turn.turnId === 'om_typo')?.passedBySuccessor).toBe(true);
    restored.absorb(recovery.history);
    restored.ingest(recovery.live);
    expect(restored.drainEmittable().map(turn => [turn.turnId, turn.isLocal === true, turn.finalText])).toEqual([
      ['om_ask', false, 'answer B'],
      ['om_typo', false, 'late answer A'],
    ]);
  });

  it('does not replay the already drained successor while restoring a passed mark', () => {
    const queue = adoptQueue(12_000);
    queue.mark('om_typo', typo, 10_000);
    queue.mark('om_ask', ask, 10_500);
    queue.ingest([event('user', 11_000, ask), event('assistant_final', 12_000, 'answer B')]);
    expect(queue.drainEmittable()).toMatchObject([{ turnId: 'om_ask', finalText: 'answer B' }]);
    checkpointCodexAdoptTurns(path, rollout, queue, 700);
    expect(readBridgeTurnJournal(path)).toMatchObject([
      { turnId: 'om_typo', passedBySuccessor: { replayFloorMs: 12_000 }, offsetAtMark: 700 },
    ]);

    const restored = adoptQueue(30_000);
    const recovery = restoreCodexAdoptTurns(path, rollout, restored, [
      event('user', 11_000, ask), event('assistant_final', 12_000, 'answer B'),
      event('user', 21_000, typo), event('assistant_final', 22_000, 'late answer A'),
    ], 25_000, 30_000);
    expect(restored.peek().find(turn => turn.turnId === 'om_typo')?.passedBySuccessor).toBe(true);
    restored.absorb(recovery.history);
    restored.ingest(recovery.live);
    expect(restored.drainEmittable().map(turn => [turn.turnId, turn.isLocal === true, turn.finalText])).toEqual([
      ['om_typo', false, 'late answer A'],
    ]);
  });

  it('uses the passed byte cursor to reject old rows without losing a same-ms late append', () => {
    const atOffset = (kind: CodexBridgeEvent['kind'], timestampMs: number, text: string, offset: number): CodexBridgeEvent => ({
      ...event(kind, timestampMs, text), uuid: `stable-${kind}-${text}`, rolloutPath: rollout, rolloutOffset: offset,
    });
    const queue = adoptQueue(12_000);
    queue.mark('om_typo', typo, 10_000);
    queue.mark('om_ask', ask, 10_500);
    queue.ingest([atOffset('user', 11_000, ask, 100), atOffset('assistant_final', 12_000, 'answer B', 200)]);
    expect(queue.drainEmittable()).toMatchObject([{ turnId: 'om_ask', finalText: 'answer B' }]);
    checkpointCodexAdoptTurns(path, rollout, queue, 250);

    const restored = adoptQueue(30_000);
    const recovery = restoreCodexAdoptTurns(path, rollout, restored, [
      atOffset('user', 11_000, ask, 100), atOffset('assistant_final', 12_000, 'answer B', 200),
      // The append happened after the checkpoint but shares its millisecond
      // timestamp. Only the newer byte offset can distinguish it from history.
      atOffset('user', 12_000, typo, 250), atOffset('assistant_final', 12_000, 'late answer A', 300),
    ], 25_000, 30_000);
    expect(restored.peek().find(turn => turn.turnId === 'om_typo')?.passedBySuccessor).toBe(true);
    restored.absorb(recovery.history);
    restored.ingest(recovery.live);
    expect(restored.drainEmittable().map(turn => [turn.turnId, turn.isLocal === true, turn.finalText])).toEqual([
      ['om_typo', false, 'late answer A'],
    ]);
  });

  it('drops the old byte floor after re-anchoring and uses the passed time floor', () => {
    const atOffset = (kind: CodexBridgeEvent['kind'], timestampMs: number, text: string, offset: number): CodexBridgeEvent => ({
      ...event(kind, timestampMs, text),
      uuid: `${rollout}#antigravity-generation-1:${offset}`,
      rolloutPath: rollout,
      rolloutOffset: offset,
    });
    const queue = adoptQueue(12_000);
    queue.mark('om_typo', typo, 10_000);
    queue.mark('om_ask', ask, 10_500);
    queue.ingest([
      atOffset('user', 11_000, ask, 10),
      atOffset('assistant_final', 12_000, 'answer B', 20),
    ]);
    expect(queue.drainEmittable()).toMatchObject([{ turnId: 'om_ask', finalText: 'answer B' }]);
    checkpointCodexAdoptTurns(path, rollout, queue, 1_000_000);
    const events = [
      atOffset('user', 11_000, ask, 10),
      atOffset('assistant_final', 12_000, 'answer B', 20),
      atOffset('user', 21_000, typo, 30),
      atOffset('assistant_final', 22_000, 'late answer A', 40),
    ];

    const control = adoptQueue(30_000);
    const oldCoordinates = restoreCodexAdoptTurns(path, rollout, control, events, 25_000, 30_000);
    control.absorb(oldCoordinates.history);
    control.ingest(oldCoordinates.live);
    expect(control.drainEmittable()).toEqual([]);

    const restored = adoptQueue(30_000);
    const recovery = restoreCodexAdoptTurns(
      path, rollout, restored, events, 25_000, 30_000, { transcriptReanchored: true },
    );
    restored.absorb(recovery.history);
    restored.ingest(recovery.live);
    expect(restored.drainEmittable()).toMatchObject([{ turnId: 'om_typo', finalText: 'late answer A' }]);
  });

  it('keeps a restored passed mark through attach-prune until its late record arrives', () => {
    const queue = adoptQueue(12_000);
    queue.mark('om_typo', typo, 10_000, undefined, { jsonlPath: rollout, offsetAtMark: 0 });
    queue.mark('om_ask', ask, 10_500, undefined, { jsonlPath: rollout, offsetAtMark: 100 });
    queue.ingest([event('user', 11_000, ask)]);
    checkpointCodexAdoptTurns(path, rollout, queue, 500);

    let now = 25_000;
    const restored = new CodexBridgeQueue(() => now);
    restored.setLocalTurns(true, 9_000);
    restored.setWholeInputPassing(true);
    const recovery = restoreCodexAdoptTurns(path, rollout, restored, [
      event('user', 11_000, ask), event('assistant_final', 12_000, 'answer B'),
    ], 15_000, now);
    restored.absorb(recovery.history);
    restored.ingest(recovery.live);
    const emitted: CodexPendingTurn[] = [];
    const dropped = pruneExpiredPreStartHeadsAndEmit(
      restored, () => emitted.push(...restored.drainEmittable()), now,
    );
    const ready = [...emitted, ...restored.drainEmittable()];
    expect(ready.map(turn => [turn.turnId, turn.finalText])).toEqual([['om_ask', 'answer B']]);
    expect(dropped).toEqual([]);
    expect(restored.peek().find(turn => turn.turnId === 'om_typo')?.passedBySuccessor).toBe(true);
    checkpointCodexAdoptTurns(path, rollout, restored, 700);
    expect(readBridgeTurnJournal(path).map(entry => entry.turnId)).toEqual(['om_typo']);

    restored.ingest([event('user', 21_000, typo), event('assistant_final', 22_000, 'late answer A')]);
    expect(restored.drainEmittable().map(turn => [turn.turnId, turn.isLocal === true, turn.finalText])).toEqual([
      ['om_typo', false, 'late answer A'],
    ]);
  });

  it('bounds the restored revival lease without treating it as previous-worker activity', () => {
    const queue = adoptQueue(12_000);
    queue.mark('om_typo', typo, 10_000);
    queue.mark('om_ask', ask, 10_500);
    queue.ingest([event('user', 11_000, ask)]);
    checkpointCodexAdoptTurns(path, rollout, queue, 500);

    let now = 25_000;
    const restored = new CodexBridgeQueue(() => now);
    restored.setLocalTurns(true, 9_000);
    restored.setWholeInputPassing(true);
    const recovery = restoreCodexAdoptTurns(path, rollout, restored, [
      event('user', 11_000, ask), event('assistant_final', 12_000, 'answer B'),
    ], 15_000, now);
    restored.absorb(recovery.history);
    restored.ingest(recovery.live);
    expect(restored.drainEmittable().map(turn => turn.turnId)).toEqual(['om_ask']);
    const passed = restored.peek().find(turn => turn.turnId === 'om_typo');
    expect(passed?.restoredPassedRevivalUntilMs).toBeDefined();
    expect(selectStaleRestoredJournalTurns(restored.peek())).toEqual([]);
    now = passed!.restoredPassedRevivalUntilMs!;
    expect(restored.pruneExpiredPreStartHeads(now)).toEqual([]);
    now += 1;
    expect(restored.pruneExpiredPreStartHeads(now).map(turn => turn.turnId)).toEqual(['om_typo']);
  });

  it('a restart before the pass still gives the reply to the input whose whole text arrived', () => {
    const before = adoptQueue(10_600);
    before.mark('om_typo', typo, 10_000);
    before.mark('om_ask', ask, 10_500);
    checkpointCodexAdoptTurns(path, rollout, before);
    // The journal carries a digest, never the prompt itself.
    expect(JSON.stringify(readBridgeTurnJournal(path))).not.toContain('压缩包');

    const queue = adoptQueue(20_000);
    const result = restoreCodexAdoptTurns(path, rollout, queue,
      [event('user', 11_000, ask), event('assistant_final', 12_000, 'downloaded')], 15_000, 20_000);
    expect(result.restored).toBe(2);
    queue.absorb(result.history);
    queue.ingest(result.live);
    const ready = queue.drainEmittable();
    expect(ready.map(turn => ({ turnId: turn.turnId, local: turn.isLocal === true, finalText: turn.finalText })))
      .toEqual([{ turnId: 'om_ask', local: false, finalText: 'downloaded' }]);
  });
});

describe('Antigravity scheduled frontier replay', () => {
  it('recovers a pre-attach scheduled chain without releasing older ordinary output', () => {
    const queue = new CodexBridgeQueue(() => 5_000);
    queue.restoreScheduledTaskAnchors(new Map([['cid/task-1', 'om_origin']]));
    const oldUser = { ...event('user', 100, 'ordinary old'), rolloutOffset: 10 };
    const oldFinal = { ...event('assistant_final', 200, 'ordinary old answer'), rolloutOffset: 20 };
    const wake: CodexBridgeEvent = {
      kind: 'scheduled_turn_start', timestampMs: 1_000, text: '', uuid: 'scheduled-wake-old',
      scheduledTaskId: 'cid/task-1', scheduledFireId: 'cid/task-1@step-4', rolloutOffset: 100,
    };
    const scheduledFinal = { ...event('assistant_final', 1_100, 'missed cron report'), rolloutOffset: 110 };
    const result = restoreCodexAdoptTurns(path, rollout, queue,
      [oldUser, oldFinal, wake, scheduledFinal], 5_000, 5_000,
      { scheduledRecoveryFromOffset: 100 });

    expect(result.history).toEqual([oldUser, oldFinal]);
    expect(result.live).toEqual([wake, scheduledFinal]);
    queue.absorb(result.history);
    queue.ingest(result.live);
    expect(queue.drainEmittable()).toMatchObject([{
      turnId: 'scheduled-cid/task-1@step-4', isScheduled: true,
      replyAnchorTurnId: 'om_origin', finalText: 'missed cron report',
    }]);
  });

  it('recovers a detached scheduled turn older than localLowerBoundMs - 5s while keeping pre-frontier scheduled turns in history', () => {
    const queue = new CodexBridgeQueue(() => 100_000);
    // Simulate zero-prompt worker boot 60s after the detached cron fired.
    queue.setLocalTurns(true, 100_000);
    queue.restoreScheduledTaskAnchors(new Map([['cid/task-1', 'om_origin']]));

    // An older pre-frontier scheduled turn (already delivered before detach, pulled in
    // because an earlier ordinary mark lowered fromOffset/cutoff) must stay in history.
    const preFrontierWake: CodexBridgeEvent = {
      kind: 'scheduled_turn_start', timestampMs: 35_000, text: '', uuid: 'wake-pre-frontier',
      scheduledTaskId: 'cid/task-1', scheduledFireId: 'cid/task-1@step-2', rolloutOffset: 50,
    };
    const preFrontierFinal = { ...event('assistant_final', 35_100, 'already delivered report'), rolloutOffset: 60 };

    // A detached post-frontier scheduled turn fired 60s before Worker 2 booted.
    const postFrontierWake: CodexBridgeEvent = {
      kind: 'scheduled_turn_start', timestampMs: 40_000, text: '', uuid: 'wake-post-frontier',
      scheduledTaskId: 'cid/task-1', scheduledFireId: 'cid/task-1@step-4', rolloutOffset: 100,
    };
    const postFrontierFinal = { ...event('assistant_final', 40_100, 'detached report 60s before boot'), rolloutOffset: 110 };

    const result = restoreCodexAdoptTurns(
      path,
      rollout,
      queue,
      [preFrontierWake, preFrontierFinal, postFrontierWake, postFrontierFinal],
      30_000,
      100_000,
      { scheduledRecoveryFromOffset: 100 },
    );

    expect(result.history).toEqual([preFrontierWake, preFrontierFinal]);
    expect(result.live).toEqual([postFrontierWake, postFrontierFinal]);
    expect([...(result.recoveredScheduledTurnUuids ?? [])]).toEqual(['wake-post-frontier']);

    queue.absorb(result.history);
    queue.ingest(
      result.live,
      result.recoveredScheduledTurnUuids ? { recoveredScheduledTurnUuids: result.recoveredScheduledTurnUuids } : undefined,
    );
    expect(queue.drainEmittable()).toMatchObject([{
      turnId: 'scheduled-cid/task-1@step-4',
      isScheduled: true,
      replyAnchorTurnId: 'om_origin',
      finalText: 'detached report 60s before boot',
    }]);
  });
});
