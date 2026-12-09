import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { drainAntigravityTranscript, hasAntigravityPendingTasks, type AntigravityTranscriptState } from '../src/services/antigravity-transcript.js';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import { shouldNotifyTurnFailure, turnRetryOffer } from '../src/services/turn-failure-notice.js';

let root: string;
let path: string;
let offset: number;
let state: AntigravityTranscriptState;
let pendingTail: string;
const time = Date.parse('2026-11-21T00:00:00Z');
const user = (content: string) => ({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content });
const final = (content: string) => ({ type: 'PLANNER_RESPONSE', content });
const created = (id: string) => ({ type: 'GENERIC', status: 'DONE', content: `Created the following subagent:\n{\n  "conversationId": "${id}"\n}` });
const reply = (id: string) => ({ type: 'SYSTEM_MESSAGE', content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-21T00:00:10Z sender=${id} priority=MESSAGE_PRIORITY_HIGH content=结果😀\n</SYSTEM_MESSAGE>` });
const tools = (name: string, args: unknown = {}) => ({ type: 'PLANNER_RESPONSE', tool_calls: [{ name, args }] });
function encoded(record: object) { return JSON.stringify({ created_at: new Date(time).toISOString(), ...record }) + '\n'; }
function append(...records: object[]) { appendFileSync(path, records.map(encoded).join('')); }
function drain(adoptMode = true, flushTrailingFinal = false) {
  const result = drainAntigravityTranscript(path, offset, state, { adoptMode, flushTrailingFinal });
  offset = result.newOffset;
  state = result.state;
  pendingTail = result.pendingTail;
  return result.events;
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(time);
  root = mkdtempSync(join(tmpdir(), 'agy-review-'));
  path = join(root, 'transcript.jsonl');
  writeFileSync(path, '');
  offset = 0;
  state = {};
  pendingTail = '';
});
afterEach(() => { vi.useRealTimers(); rmSync(root, { recursive: true, force: true }); });

describe('Antigravity subagent waits in adopt mode', () => {
  it('aborts an interrupted adopt Lark turn, attributes local replacement separately and ignores orphan finals', () => {
    const queue = new CodexBridgeQueue();
    queue.setLocalTurns(true, time);
    queue.mark('lark-1', 'Lark review', time, undefined, undefined, undefined, true);
    append(user('Lark review'), created('a'), created('b'), final('Waiting'));
    queue.ingest(drain());
    const oldSource = state.sourceTurnId;
    expect(drain(true, true)).toEqual([]);
    append(user('Terminal follow-up'), final('Local reply'));
    const allEvents = drain(true, true);
    expect(allEvents[0]).toMatchObject({ kind: 'cot', assistantMessage: 'Waiting', antigravityBackgroundProgress: true, sourceTurnId: oldSource });
    const events = allEvents.filter(e => e.kind !== 'cot');
    expect(events[0]).toMatchObject({
      kind: 'turn_aborted',
      sourceTurnId: oldSource,
      terminalErrorCode: 'antigravity_turn_superseded',
    });
    expect(events[2]).toMatchObject({ kind: 'assistant_final', text: 'Local reply', sourceTurnId: events[1].sourceTurnId });
    queue.ingest(events);
    const delivered = queue.drainEmittable();
    expect(delivered[0]).toMatchObject({
      turnId: 'lark-1',
      finalText: '',
      terminalStatus: 'ambiguous',
      terminalErrorCode: 'antigravity_turn_superseded',
    });
    expect(shouldNotifyTurnFailure({
      status: delivered[0]!.terminalStatus!,
      errorCode: delivered[0]!.terminalErrorCode,
    })).toBe(false);
    expect(turnRetryOffer({
      status: delivered[0]!.terminalStatus!,
      errorCode: delivered[0]!.terminalErrorCode,
    })).toBe('none');
    expect(delivered[1]).toMatchObject({ finalText: 'Local reply', isLocal: true });
    append(reply('a'), reply('b'), final('Old callback narration'));
    queue.ingest(drain(true, true));
    expect(queue.drainEmittable()).toEqual([]);
  });

  it('marks an unfinalized adopt turn without pending tasks as superseded on explicit follow-up', () => {
    const queue = new CodexBridgeQueue();
    queue.setLocalTurns(true, time);
    queue.mark('lark-1', 'Lark question', time, undefined, undefined, undefined, true);
    append(user('Lark question'), tools('read_file'));
    queue.ingest(drain());
    const oldSource = state.sourceTurnId;
    expect(hasAntigravityPendingTasks(state)).toBe(false);
    expect(state.provisionalFinal).toBeUndefined();
    append(user('Terminal follow-up'), final('Follow-up answer'));
    const events = drain(true, true);
    expect(events[0]).toMatchObject({
      kind: 'turn_aborted',
      sourceTurnId: oldSource,
      terminalErrorCode: 'antigravity_turn_superseded',
    });
    queue.ingest(events);
    const delivered = queue.drainEmittable();
    expect(delivered[0]).toMatchObject({
      turnId: 'lark-1',
      finalText: '',
      terminalStatus: 'ambiguous',
      terminalErrorCode: 'antigravity_turn_superseded',
    });
    expect(shouldNotifyTurnFailure({
      status: delivered[0]!.terminalStatus!,
      errorCode: delivered[0]!.terminalErrorCode,
    })).toBe(false);
    expect(delivered[1]).toMatchObject({ finalText: 'Follow-up answer', isLocal: true });
  });

  it('keeps an unrecovered ERROR_MESSAGE turn untyped so a follow-up still surfaces the failure', () => {
    const queue = new CodexBridgeQueue();
    queue.setLocalTurns(true, time);
    queue.mark('lark-err', 'Lark question', time, undefined, undefined, undefined, true);
    append(
      user('Lark question'),
      { type: 'ERROR_MESSAGE', content: 'error: generation failed' },
      { type: 'CHECKPOINT' },
    );
    queue.ingest(drain());
    const oldSource = state.sourceTurnId;
    // State survives serialization between drains.
    state = JSON.parse(JSON.stringify(state));
    append(user('Follow-up after error'), final('Second answer'));
    const events = drain(true, true);
    expect(events[0]).toMatchObject({ kind: 'turn_aborted', sourceTurnId: oldSource });
    expect(events[0]!.terminalErrorCode).toBeUndefined();
    queue.ingest(events);
    const delivered = queue.drainEmittable();
    expect(delivered[0]).toMatchObject({
      turnId: 'lark-err',
      finalText: '',
      terminalStatus: 'ambiguous',
      terminalErrorCode: 'structured_turn_aborted',
    });
    expect(shouldNotifyTurnFailure({
      status: delivered[0]!.terminalStatus!,
      errorCode: delivered[0]!.terminalErrorCode,
    })).toBe(true);
    expect(delivered[1]).toMatchObject({ finalText: 'Second answer', isLocal: true });
  });

  it.each([
    ['foreground planner tool', { ...tools('read_file'), step_index: 10 }],
    ['task-poll planner tool', { ...tools('manage_task', { Action: '"status"' }), step_index: 10 }],
    ['background RUNNING', { type: 'GENERIC', status: 'RUNNING', step_index: 10, content: 'Tool is running as a background task with task id: conv/task-10' }],
    ['GENERIC DONE', { type: 'GENERIC', status: 'DONE', step_index: 10, content: 'ok' }],
    ['waking SYSTEM_MESSAGE', { ...reply('conv/task-1'), step_index: 10 }],
  ])('clears the error latch on a strictly newer logical %s so a follow-up marks the turn superseded', (_label, recoveryRecord) => {
    const queue = new CodexBridgeQueue();
    queue.setLocalTurns(true, time);
    queue.mark('lark-recovered', 'Lark question', time, undefined, undefined, undefined, true);
    append(
      { ...user('Lark question'), step_index: 1 },
      { type: 'ERROR_MESSAGE', step_index: 9, content: 'retry the model' },
      recoveryRecord,
    );
    queue.ingest(drain());
    expect(state.endedWithError).toBeUndefined();
    expect(state.errorStep).toBeUndefined();
    append({ ...user('Follow-up after recovery'), step_index: 11 }, { ...final('Follow-up answer'), step_index: 12 });
    const events = drain(true, true);
    expect(events[0]).toMatchObject({
      kind: 'turn_aborted',
      terminalErrorCode: 'antigravity_turn_superseded',
    });
    queue.ingest(events);
    const delivered = queue.drainEmittable();
    expect(delivered[0]).toMatchObject({
      turnId: 'lark-recovered',
      terminalStatus: 'ambiguous',
      terminalErrorCode: 'antigravity_turn_superseded',
    });
    expect(shouldNotifyTurnFailure({
      status: delivered[0]!.terminalStatus!,
      errorCode: delivered[0]!.terminalErrorCode,
    })).toBe(false);
  });

  it.each([
    ['older out-of-order RUNNING', 9, { type: 'GENERIC', status: 'RUNNING', step_index: 2, content: 'Tool is running as a background task with task id: conv/task-1' }],
    ['older out-of-order task-poll', 9, { ...tools('manage_task', { Action: '"status"' }), step_index: 3 }],
    ['older out-of-order foreground tool', 9, { ...tools('read_file'), step_index: 4 }],
    ['older out-of-order GENERIC DONE', 9, { type: 'GENERIC', status: 'DONE', step_index: 5, content: 'late tool output' }],
    ['older out-of-order waking SYSTEM_MESSAGE', 9, { ...reply('conv/task-1'), step_index: 6 }],
    ['recovery missing step_index', 9, tools('read_file')],
    ['error missing step_index', undefined, { ...tools('read_file'), step_index: 10 }],
  ])('preserves the error latch across %s so a follow-up still surfaces the failure', (_label, errorStep, lateRecord) => {
    const queue = new CodexBridgeQueue();
    queue.setLocalTurns(true, time);
    queue.mark('lark-late', 'first', time, undefined, undefined, undefined, true);
    append(
      { ...user('first'), step_index: 1 },
      { type: 'ERROR_MESSAGE', ...(errorStep !== undefined ? { step_index: errorStep } : {}), content: 'generation failed' },
    );
    queue.ingest(drain());
    expect(state.endedWithError).toBe(true);
    expect(state.errorStep).toBe(errorStep);
    // Survive serialization before the late record lands.
    state = JSON.parse(JSON.stringify(state));
    append(lateRecord);
    queue.ingest(drain());
    expect(state.endedWithError).toBe(true);
    expect(state.errorStep).toBe(errorStep);

    append({ ...user('second'), step_index: 10 }, { ...final('Second answer'), step_index: 11 });
    const events = drain(true, true);
    expect(events[0]).toMatchObject({ kind: 'turn_aborted' });
    expect(events[0]!.terminalErrorCode).toBeUndefined();
    queue.ingest(events);
    const delivered = queue.drainEmittable();
    expect(delivered[0]).toMatchObject({
      turnId: 'lark-late',
      finalText: '',
      terminalStatus: 'ambiguous',
      terminalErrorCode: 'structured_turn_aborted',
    });
    expect(shouldNotifyTurnFailure({
      status: delivered[0]!.terminalStatus!,
      errorCode: delivered[0]!.terminalErrorCode,
    })).toBe(true);
  });

  it.each([
    ['older out-of-order content', 9, { ...final('Stale pre-error text'), step_index: 8 }],
    ['unindexed content after step-indexed error', 9, final('Unindexed text')],
    ['step-indexed content after unindexed error', undefined, { ...final('Mismatched step text'), step_index: 10 }],
  ])('does not let %s promote an errored turn to completed via flush or follow-up', (_label, errorStep, lateContent) => {
    const queue = new CodexBridgeQueue();
    queue.setLocalTurns(true, time);
    queue.mark('lark-err-content', 'first', time, undefined, undefined, undefined, true);
    append(
      { ...user('first'), step_index: 1 },
      { type: 'ERROR_MESSAGE', ...(errorStep !== undefined ? { step_index: errorStep } : {}), content: 'generation failed' },
      lateContent,
    );
    queue.ingest(drain(true, true));
    expect(state.provisionalFinal).toBeUndefined();
    expect(state.endedWithError).toBe(true);
    expect(state.errorStep).toBe(errorStep);
    expect(queue.drainEmittable()).toEqual([]);

    append({ ...user('second'), step_index: 10 }, { ...final('Second answer'), step_index: 11 });
    const events = drain(true, true);
    expect(events[0]).toMatchObject({ kind: 'turn_aborted' });
    expect(events[0]!.terminalErrorCode).toBeUndefined();
    queue.ingest(events);
    const delivered = queue.drainEmittable();
    expect(delivered[0]).toMatchObject({
      turnId: 'lark-err-content',
      finalText: '',
      terminalStatus: 'ambiguous',
      terminalErrorCode: 'structured_turn_aborted',
    });
    expect(shouldNotifyTurnFailure({
      status: delivered[0]!.terminalStatus!,
      errorCode: delivered[0]!.terminalErrorCode,
    })).toBe(true);
    expect(delivered[1]).toMatchObject({ finalText: 'Second answer', isLocal: true });
  });

  it('allows a strictly newer content-only recovery step after ERROR_MESSAGE to complete normally', () => {
    const queue = new CodexBridgeQueue();
    queue.setLocalTurns(true, time);
    queue.mark('lark-content-recovered', 'first', time, undefined, undefined, undefined, true);
    append(
      { ...user('first'), step_index: 1 },
      { type: 'ERROR_MESSAGE', step_index: 9, content: 'retry the model' },
      { ...final('Recovered answer'), step_index: 10 },
    );
    const events = drain(true, true);
    expect(state.endedWithError).toBeUndefined();
    expect(state.errorStep).toBeUndefined();
    queue.ingest(events);
    expect(queue.drainEmittable()).toMatchObject([{
      turnId: 'lark-content-recovered',
      finalText: 'Recovered answer',
    }]);
  });

  it.each([
    [
      'indexed error followed by unindexed error',
      { type: 'ERROR_MESSAGE', step_index: 9, content: 'indexed failure' },
      { type: 'ERROR_MESSAGE', content: 'unindexed failure' },
    ],
    [
      'unindexed error followed by indexed error',
      { type: 'ERROR_MESSAGE', content: 'unindexed failure' },
      { type: 'ERROR_MESSAGE', step_index: 9, content: 'indexed failure' },
    ],
  ])('keeps errorStep uncomparable across %s so a later numeric step cannot clear the latch', (_label, firstError, secondError) => {
    const queue = new CodexBridgeQueue();
    queue.setLocalTurns(true, time);
    queue.mark('lark-mixed-err', 'first', time, undefined, undefined, undefined, true);
    append(
      { ...user('first'), step_index: 1 },
      firstError,
      secondError,
    );
    queue.ingest(drain());
    expect(state.endedWithError).toBe(true);
    expect(state.errorStep).toBeUndefined();

    append({ ...tools('read_file'), step_index: 10 });
    queue.ingest(drain());
    expect(state.endedWithError).toBe(true);
    expect(state.errorStep).toBeUndefined();

    append({ ...user('second'), step_index: 11 }, { ...final('Second answer'), step_index: 12 });
    const events = drain(true, true);
    expect(events[0]).toMatchObject({ kind: 'turn_aborted' });
    expect(events[0]!.terminalErrorCode).toBeUndefined();
    queue.ingest(events);
    const delivered = queue.drainEmittable();
    expect(delivered[0]).toMatchObject({
      turnId: 'lark-mixed-err',
      finalText: '',
      terminalStatus: 'ambiguous',
      terminalErrorCode: 'structured_turn_aborted',
    });
    expect(shouldNotifyTurnFailure({
      status: delivered[0]!.terminalStatus!,
      errorCode: delivered[0]!.terminalErrorCode,
    })).toBe(true);
  });

  it.each([
    [
      'indexed error followed by unindexed error',
      { type: 'ERROR_MESSAGE', step_index: 9, content: 'indexed failure' },
      { type: 'ERROR_MESSAGE', content: 'unindexed failure' },
    ],
    [
      'unindexed error followed by indexed error',
      { type: 'ERROR_MESSAGE', content: 'unindexed failure' },
      { type: 'ERROR_MESSAGE', step_index: 9, content: 'indexed failure' },
    ],
  ])('blocks unindexed content-only flush after mixed %s', (_label, firstError, secondError) => {
    const queue = new CodexBridgeQueue();
    queue.setLocalTurns(true, time);
    queue.mark('lark-mixed-content', 'first', time, undefined, undefined, undefined, true);
    append(
      { ...user('first'), step_index: 1 },
      firstError,
      secondError,
    );
    queue.ingest(drain());
    expect(state.endedWithError).toBe(true);
    expect(state.errorStep).toBeUndefined();
    expect(state.errorLatchMixed).toBe(true);
    // Survive JSON serialization before unindexed content lands.
    state = JSON.parse(JSON.stringify(state));
    append(final('unproven answer'));
    queue.ingest(drain(true, true));
    expect(state.provisionalFinal).toBeUndefined();
    expect(state.endedWithError).toBe(true);
    expect(state.errorLatchMixed).toBe(true);
    expect(queue.drainEmittable()).toEqual([]);

    append({ ...user('second'), step_index: 11 }, { ...final('Second answer'), step_index: 12 });
    const events = drain(true, true);
    expect(events[0]).toMatchObject({ kind: 'turn_aborted' });
    expect(events[0]!.terminalErrorCode).toBeUndefined();
    queue.ingest(events);
    const delivered = queue.drainEmittable();
    expect(delivered[0]).toMatchObject({
      turnId: 'lark-mixed-content',
      finalText: '',
      terminalStatus: 'ambiguous',
      terminalErrorCode: 'structured_turn_aborted',
    });
    expect(shouldNotifyTurnFailure({
      status: delivered[0]!.terminalStatus!,
      errorCode: delivered[0]!.terminalErrorCode,
    })).toBe(true);
    expect(delivered[1]).toMatchObject({ finalText: 'Second answer', isLocal: true });
  });

  it('keeps pure legacy step-less content recovery working when no indexed error occurred', () => {
    const queue = new CodexBridgeQueue();
    queue.setLocalTurns(true, time);
    queue.mark('lark-legacy-content', 'first', time, undefined, undefined, undefined, true);
    append(
      user('first'),
      { type: 'ERROR_MESSAGE', content: 'legacy transient error' },
    );
    queue.ingest(drain());
    expect(state.endedWithError).toBe(true);
    expect(state.errorStep).toBeUndefined();
    expect(state.errorLatchMixed).toBeUndefined();

    append(final('Legacy recovered answer'));
    queue.ingest(drain(true, true));
    expect(queue.drainEmittable()).toMatchObject([{
      turnId: 'lark-legacy-content',
      finalText: 'Legacy recovered answer',
    }]);
  });

  it('retains the highest errorStep across out-of-order numeric errors before allowing recovery', () => {
    const queue = new CodexBridgeQueue();
    queue.setLocalTurns(true, time);
    queue.mark('lark-max-err', 'first', time, undefined, undefined, undefined, true);
    append(
      { ...user('first'), step_index: 1 },
      { type: 'ERROR_MESSAGE', step_index: 12, content: 'newer failure' },
      { type: 'ERROR_MESSAGE', step_index: 9, content: 'older late failure' },
    );
    queue.ingest(drain());
    expect(state.endedWithError).toBe(true);
    expect(state.errorStep).toBe(12);

    // step 10 is newer than 9 but older than max errorStep 12 → stays latched.
    append({ ...tools('read_file'), step_index: 10 });
    queue.ingest(drain());
    expect(state.endedWithError).toBe(true);
    expect(state.errorStep).toBe(12);

    // step 13 is strictly newer than 12 → clears latch so follow-up marks superseded.
    append({ ...tools('read_file'), step_index: 13 });
    queue.ingest(drain());
    expect(state.endedWithError).toBeUndefined();
    expect(state.errorStep).toBeUndefined();

    append({ ...user('second'), step_index: 14 }, { ...final('Second answer'), step_index: 15 });
    const events = drain(true, true);
    expect(events[0]).toMatchObject({
      kind: 'turn_aborted',
      terminalErrorCode: 'antigravity_turn_superseded',
    });
    queue.ingest(events);
    const delivered = queue.drainEmittable();
    expect(delivered[0]).toMatchObject({
      turnId: 'lark-max-err',
      terminalStatus: 'ambiguous',
      terminalErrorCode: 'antigravity_turn_superseded',
    });
    expect(shouldNotifyTurnFailure({
      status: delivered[0]!.terminalStatus!,
      errorCode: delivered[0]!.terminalErrorCode,
    })).toBe(false);
  });

  it('cancels one agent while preserving the other and a command wait after state serialization', () => {
    append(user('review'), created('a'), created('b'), { type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task' }, final('Waiting'));
    drain();
    state = JSON.parse(JSON.stringify(state));
    append(tools('manage_subagents', { Action: '"kill"', ConversationIds: '["a"]' }), final('Still waiting'));
    expect(drain(true, true)).toEqual([]);
    expect(state).toMatchObject({ hasPendingTask: true, pendingSubagentIds: ['b'] });
    append(reply('b'), final('Command remains'));
    const afterSubagent = drain(true, true);
    expect(afterSubagent.filter(e => !e.antigravityBackgroundProgress)).toEqual([]);
    expect(afterSubagent.filter(e => e.antigravityBackgroundProgress).map(e => e.assistantMessage)).toEqual(['Still waiting']);
    append(reply('parent/task-1'), final('Completed'));
    const afterTask = drain(true, true);
    expect(afterTask.filter(e => e.kind === 'assistant_final')).toEqual([expect.objectContaining({ text: 'Completed' })]);
    expect(afterTask.filter(e => e.antigravityBackgroundProgress).map(e => e.assistantMessage)).toEqual(['Command remains']);
  });

  it('retains the exact adopt input source across foreground tools, notices, errors, replies and kill_all', () => {
    append(user('review'), created('a'), created('b'), final('Waiting'));
    const input = drain()[0];
    for (const record of [
      tools('read_file'),
      { type: 'GENERIC', status: 'DONE', content: 'file contents' },
      { type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>\nReminder: be concise.\n</SYSTEM_MESSAGE>' },
      { type: 'ERROR_MESSAGE', content: 'retry the model' },
      reply('a'),
      tools('manage_subagents', { Action: '"kill_all"' }),
    ]) {
      append(record);
      expect(drain(true, true)).toEqual([]);
      expect(state.sourceTurnId).toBe(input.sourceTurnId);
    }
    expect(state.provisionalFinal).toBeUndefined();
    expect(hasAntigravityPendingTasks(state)).toBe(false);
    append(final('Stopped review'));
    const result = drain(true, true);
    expect(result).toEqual([expect.objectContaining({ text: 'Stopped review', sourceTurnId: input.sourceTurnId })]);
    expect(state.sourceTurnId).toBeUndefined();
    append(final('Unattributed follow-up'));
    expect(drain(true, true)).toEqual([]);
  });

  it.each([false, true])('clears adopt source after an EOF final flush (idle flush=%s)', idleFlush => {
    append(user('review'), created('a'), final('Waiting'), reply('a'), final('Completed'));
    const input = drain()[0];
    let result;
    if (idleFlush) result = drain(true, true);
    else { append({ type: 'CHECKPOINT' }); result = drain(true, true); }
    expect(result).toEqual([expect.objectContaining({ text: 'Completed', sourceTurnId: input.sourceTurnId })]);
    expect(state.sourceTurnId).toBeUndefined();
    expect(state.provisionalFinal).toBeUndefined();
    expect(hasAntigravityPendingTasks(state)).toBe(false);
    append(reply('a'), final('Duplicate result narration'));
    expect(drain(true, true)).toEqual([]);
  });

  it('keeps state and attribution across a half-written explicit new input', () => {
    append(user('first'), created('a'), final('Waiting'));
    drain();
    const oldSource = state.sourceTurnId;
    const bytes = Buffer.from(encoded(user('第二问😀')));
    const split = bytes.indexOf(Buffer.from('😀')) + 2;
    appendFileSync(path, bytes.subarray(0, split));
    expect(drain(true, true)).toEqual([]);
    expect(state.sourceTurnId).toBe(oldSource);
    expect(state.pendingSubagentIds).toEqual(['a']);
    expect(pendingTail).not.toBe('');
    state = JSON.parse(JSON.stringify(state));
    appendFileSync(path, bytes.subarray(split));
    const allEvents = drain(true, true);
    expect(allEvents[0]).toMatchObject({ kind: 'cot', assistantMessage: 'Waiting', antigravityBackgroundProgress: true });
    const events = allEvents.filter(e => e.kind !== 'cot');
    expect(events.map(e => e.kind)).toEqual(['turn_aborted', 'user']);
    expect(events[1].text).toBe('第二问😀');
    expect(state.sourceTurnId).toBe(events[1].sourceTurnId);
    expect(hasAntigravityPendingTasks(state)).toBe(false);
    expect(drain(true, true)).toEqual([]);
  });

  it('folds creation and replies at every byte split exactly once with serialized state recovery', () => {
    for (const record of [created('a'), reply('a')]) {
      const bytes = Buffer.from(encoded(record));
      for (let split = 1; split < bytes.length; split++) {
        writeFileSync(path, encoded(user('review')) + encoded(created('initial')) + encoded(final('Waiting')));
        offset = 0; state = {};
        drain();
        if (record.type === 'SYSTEM_MESSAGE') { append(created('a')); drain(); }
        appendFileSync(path, bytes.subarray(0, split));
        const first = drain(true, true);
        state = JSON.parse(JSON.stringify(state));
        appendFileSync(path, bytes.subarray(split));
        const second = drain(true, true);
        expect([...first, ...second]).toEqual([]);
        expect(state.pendingSubagentIds).toEqual(record.type === 'SYSTEM_MESSAGE' ? ['initial'] : ['initial', 'a']);
        expect(drain(true, true)).toEqual([]);
      }
    }
  });
});
