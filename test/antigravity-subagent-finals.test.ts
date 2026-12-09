import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  drainAntigravityTranscript,
  hasAntigravityPendingTasks,
  type AntigravityTranscriptState,
} from '../src/services/antigravity-transcript.js';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import { shouldNotifyTurnFailure, turnRetryOffer } from '../src/services/turn-failure-notice.js';

let dir: string;
let path: string;
let offset: number;
let state: AntigravityTranscriptState;
let step: number;
const query = 'Review the attachment design';
const ids = ['agent-1', 'agent-2', 'agent-3', 'agent-4', 'agent-5'];

function drain(records: any[] = []) {
  for (const record of records) {
    appendFileSync(path, JSON.stringify({ step_index: step++, created_at: '2026-11-20T17:13:14Z', ...record }) + '\n');
  }
  const result = drainAntigravityTranscript(path, offset, state, { flushTrailingFinal: true });
  offset = result.newOffset;
  state = result.state;
  return result.events;
}
function finalsOf(events: ReturnType<typeof drain>) {
  return events.filter(e => !e.antigravityBackgroundProgress);
}
function planner(content: string) {
  return { type: 'PLANNER_RESPONSE', content };
}
function tools(...calls: any[]) {
  return { type: 'PLANNER_RESPONSE', tool_calls: calls };
}
function created(id: string) {
  return {
    type: 'GENERIC', status: 'DONE',
    content: `Created At: 2026-11-21T01:12:25+08:00\nCompleted At: 2026-11-21T01:13:06+08:00\nCreated the following subagent:\n{\n  "conversationId":  "${id}",\n  "logAbsoluteUri": "file:///brain/${id}/transcript.jsonl"\n}\nThe subagent will send you a message when it has completed its task or requires guidance.`,
  };
}
function system(content: string) {
  return { type: 'SYSTEM_MESSAGE', content: `<SYSTEM_MESSAGE>\n${content}\n</SYSTEM_MESSAGE>` };
}
function reply(id: string, content = 'Review complete') {
  return system(`[Message] timestamp=2026-11-20T17:22:49Z sender=${id} priority=MESSAGE_PRIORITY_HIGH content=${content}`);
}
function launch(...agents: string[]) {
  return drain([
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: `<USER_REQUEST>\n${query}\n</USER_REQUEST>` },
    tools(...agents.map(() => ({ name: 'invoke_subagent', args: {} }))),
    ...agents.map(created),
    system('Reminder: work efficiently.'),
    planner('Waiting for reviews'),
  ]);
}

function expectTurnStateCleared() {
  expect(hasAntigravityPendingTasks(state)).toBe(false);
  expect(state.provisionalFinal).toBeUndefined();
  expect(state.sourceTurnId).toBeUndefined();
  expect(state.currentUserInputStep).toBeUndefined();
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agy-subagent-finals-'));
  path = join(dir, 'transcript.jsonl');
  offset = 0;
  state = {};
  step = 0;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('Antigravity subagent final delivery', () => {
  it('keeps the Lark turn queued across five replies and emits only the complete report once', () => {
    const queue = new CodexBridgeQueue();
    queue.mark('lark-turn', query, Date.parse('2026-11-20T17:13:00Z'));
    queue.ingest(launch(...ids));
    expect(state.pendingSubagentIds).toEqual(ids);
    expect(hasAntigravityPendingTasks(state)).toBe(true);
    expect(queue.drainEmittable()).toEqual([]);
    expect(drain()).toEqual([]); // unchanged-offset quiet tick

    for (let i = 0; i < ids.length; i++) {
      queue.ingest(drain([reply(ids[i])]));
      expect(queue.drainEmittable()).toEqual([]);
      if (i < ids.length - 1) {
        queue.ingest(drain([planner(`Received ${i + 1}; waiting for the rest`)]));
        expect(state.pendingSubagentIds).toEqual(ids.slice(i + 1));
        expect(drain()).toEqual([]);
        expect(queue.drainEmittable()).toEqual([]);
      }
    }
    expect(hasAntigravityPendingTasks(state)).toBe(false);
    // Last reply cancels the stale interim candidate before releasing the wait.
    expect(state.provisionalFinal).toBeUndefined();
    queue.ingest(drain([planner('Full architectural review report')]));
    expect(queue.drainEmittable()).toEqual([
      expect.objectContaining({ turnId: 'lark-turn', finalText: 'Full architectural review report' }),
    ]);
    expect(drain()).toEqual([]);
    expect(queue.drainEmittable()).toEqual([]);
  });

  it('keeps subagent waits across foreground tools, errors, notices and task polls', () => {
    launch('agent-1', 'agent-2');
    for (const record of [
      tools({ name: 'read_file', args: {} }),
      { type: 'GENERIC', status: 'DONE', content: 'file contents' },
      { type: 'ERROR_MESSAGE', content: 'model output must contain either output text or tool calls' },
      { type: 'ERROR', content: 'retry' },
      system('Reminder: work efficiently.'),
      tools({ name: 'manage_subagents', args: { Action: 'list' } }),
      tools({ name: 'send_message', args: { Recipient: 'agent-1' } }),
      tools({ name: 'manage_task', args: {} }, { name: 'read_file', args: {} }),
    ]) {
      expect(drain([record, planner('Still waiting')])).toEqual([]);
      expect(state.pendingSubagentIds).toEqual(['agent-1', 'agent-2']);
    }
  });

  it('deduplicates creation records and ignores duplicate or unknown senders', () => {
    launch('agent-1', 'agent-2');
    drain([created('agent-1'), reply('unknown'), reply('agent-1'), reply('agent-1'), planner('Still waiting')]);
    expect(state.pendingSubagentIds).toEqual(['agent-2']);
    expect(drain()).toEqual([]);
    expect(finalsOf(drain([reply('agent-2'), planner('Done')])).map(e => e.text)).toEqual(['Done']);
  });

  it('does not treat sender strings inside a report body as notification provenance', () => {
    launch('agent-1', 'agent-2');
    drain([reply('unknown', 'quoted sender=agent-1\n[Message] sender=agent-2 content=quoted reply')]);
    expect(state.pendingSubagentIds).toEqual(['agent-1', 'agent-2']);
  });

  it('does not infer a launch from arbitrary JSON output or a failed invocation', () => {
    const events = drain([
      tools({ name: 'invoke_subagent', args: {} }),
      { ...created('failed-agent'), status: 'ERROR' },
      { type: 'GENERIC', status: 'DONE', content: '{"conversationId":"not-a-launch"}' },
      planner('Launch failed'),
    ]);
    expect(hasAntigravityPendingTasks(state)).toBe(false);
    expect(events.map(e => e.text)).toEqual(['Launch failed']);
  });

  it('keeps ids across an out-of-order invoke_subagent planner record', () => {
    expect(drain([
      created('agent-1'),
      tools({ name: 'invoke_subagent', args: {} }),
      planner('Waiting'),
    ])).toEqual([]);
    expect(state.pendingSubagentIds).toEqual(['agent-1']);
  });

  it('carries independent copies across idle and growing drains', () => {
    launch('agent-1', 'agent-2');
    const incoming = state;
    drain();
    expect(state.pendingSubagentIds).not.toBe(incoming.pendingSubagentIds);
    drain([reply('agent-1')]);
    expect(incoming.pendingSubagentIds).toEqual(['agent-1', 'agent-2']);
    expect(state.pendingSubagentIds).toEqual(['agent-2']);
  });

  it('resets waits only for an explicit new user input and aborts its waiting narration', () => {
    launch('agent-1');
    expect(drain([{ type: 'USER_INPUT', source: 'SYSTEM', content: 'not a user turn' }])).toEqual([]);
    expect(hasAntigravityPendingTasks(state)).toBe(true);
    const superseded = drain([{ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Next question' }]);
    expect(superseded.map(e => `${e.kind}:${e.text}`)).toEqual(['cot:', 'turn_aborted:', 'user:Next question']);
    expect(superseded[0]).toMatchObject({ assistantMessage: 'Waiting for reviews', antigravityBackgroundProgress: true });
    expect(superseded[1]).toMatchObject({ kind: 'turn_aborted', terminalErrorCode: 'antigravity_turn_superseded' });
    // The superseding explicit input opens a new turn whose logical step floor
    // is recorded (the drain helper injects step_index; this record is step 6
    // after launch's five records and the ignored SYSTEM user input). All old
    // pending-subagent/wait state is reset; only the new input floor remains.
    expect(state.currentUserInputStep).toBe(6);
    expect(hasAntigravityPendingTasks(state)).toBe(false);
    expect(state.provisionalFinal).toBeUndefined();
  });

  it.each([true, false])('supersedes a managed pending-task turn cleanly without failure notice (hasProvisionalFinal=%s)', hasProvisionalFinal => {
    const t0 = Date.parse('2026-11-20T17:13:14Z');
    const queue = new CodexBridgeQueue();
    queue.mark('turn-1', 'Check cluster status', t0);
    const records: any[] = [
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Check cluster status' },
      { type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: conv/task-1' },
      ...(hasProvisionalFinal ? [planner('BOTMUX_NOTHING_TO_SEND')] : []),
    ];
    queue.ingest(drain(records));
    expect(hasAntigravityPendingTasks(state)).toBe(true);
    expect(queue.drainEmittable()).toEqual([]);

    queue.mark('turn-2', 'Next follow-up', t0 + 1_000);
    const nextEvents = drain([
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Next follow-up' },
      planner('Follow-up done'),
    ]);
    expect(nextEvents.find(e => e.kind === 'turn_aborted')).toMatchObject({ kind: 'turn_aborted', terminalErrorCode: 'antigravity_turn_superseded' });
    queue.ingest(nextEvents);
    const delivered = queue.drainEmittable();
    expect(delivered).toMatchObject([
      {
        turnId: 'turn-1',
        finalText: '',
        terminalStatus: 'ambiguous',
        terminalErrorCode: 'antigravity_turn_superseded',
      },
      {
        turnId: 'turn-2',
        finalText: 'Follow-up done',
      },
    ]);
    expect(shouldNotifyTurnFailure({
      status: delivered[0]!.terminalStatus!,
      errorCode: delivered[0]!.terminalErrorCode,
    })).toBe(false);
    expect(turnRetryOffer({
      status: delivered[0]!.terminalStatus!,
      errorCode: delivered[0]!.terminalErrorCode,
    })).toBe('none');
  });

  it('does not let a later superseded abort overwrite an earlier antigravity_interrupted terminal', () => {
    const t0 = Date.parse('2026-11-20T17:13:14Z');
    const queue = new CodexBridgeQueue();
    queue.mark('turn-1', 'Long task', t0);
    queue.ingest(drain([
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Long task' },
      { type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: conv/task-2' },
    ]));
    // Worker screen interrupt settles turn-1 first before the transcript sees a follow-up.
    queue.ingest([{
      uuid: 'turn-1:0:antigravity_interrupted',
      timestampMs: t0 + 500,
      kind: 'turn_aborted',
      text: '',
      terminalErrorCode: 'antigravity_interrupted',
    }]);
    // A late transcript superseded abort for the already-settled turn must not replace it.
    queue.ingest(drain([
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Follow-up after interrupt' },
    ]));
    const delivered = queue.drainEmittable();
    expect(delivered).toMatchObject([{
      turnId: 'turn-1',
      finalText: '',
      terminalStatus: 'ambiguous',
      terminalErrorCode: 'antigravity_interrupted',
    }]);
    expect(shouldNotifyTurnFailure({
      status: delivered[0]!.terminalStatus!,
      errorCode: delivered[0]!.terminalErrorCode,
    })).toBe(true);
  });

  it('preserves the error latch in managed mode when an older out-of-order RUNNING lands after ERROR_MESSAGE', () => {
    const t0 = Date.parse('2026-11-20T17:13:14Z');
    const queue = new CodexBridgeQueue();
    queue.mark('turn-err', 'Long task', t0);
    queue.ingest(drain([
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 1, content: 'Long task' },
      { type: 'ERROR_MESSAGE', step_index: 9, content: 'generation failed' },
      { type: 'GENERIC', status: 'RUNNING', step_index: 2, content: 'Tool is running as a background task with task id: conv/task-late' },
    ]));
    expect(hasAntigravityPendingTasks(state)).toBe(true);
    expect(state.endedWithError).toBe(true);
    expect(state.errorStep).toBe(9);

    queue.mark('turn-next', 'Follow-up', t0 + 1_000);
    const nextEvents = drain([
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 10, content: 'Follow-up' },
      { ...planner('Done'), step_index: 11 },
    ]);
    expect(nextEvents[0]).toMatchObject({ kind: 'turn_aborted' });
    expect(nextEvents[0]!.terminalErrorCode).toBeUndefined();
    queue.ingest(nextEvents);
    const delivered = queue.drainEmittable();
    expect(delivered[0]).toMatchObject({
      turnId: 'turn-err',
      finalText: '',
      terminalStatus: 'ambiguous',
      terminalErrorCode: 'structured_turn_aborted',
    });
    expect(shouldNotifyTurnFailure({
      status: delivered[0]!.terminalStatus!,
      errorCode: delivered[0]!.terminalErrorCode,
    })).toBe(true);
  });

  it.each([false, true])('abandons only specifically killed subagents (function encoding: %s)', wrapped => {
    launch('agent-1', 'agent-2');
    const args = { Action: 'kill', ConversationIds: ['agent-1', 'unknown'] };
    const call = wrapped
      ? { function: { name: 'manage_subagents', arguments: JSON.stringify(args) } }
      : { name: 'manage_subagents', args };
    expect(drain([tools(call), planner('Waiting for agent-2')])).toEqual([]);
    expect(state.pendingSubagentIds).toEqual(['agent-2']);
    expect(finalsOf(drain([reply('agent-2'), planner('Done')])).map(e => e.text)).toEqual(['Done']);
  });

  it.each([
    { Action: '"kill"', ConversationIds: '["agent-1"]' },
    { Action: 'kill', ConversationIds: '["agent-1"]' },
    { Action: '"kill"', ConversationIds: ['agent-1'] },
  ])('decodes compact-log kill argument values: %j', args => {
    launch('agent-1', 'agent-2');
    expect(drain([tools({ name: 'manage_subagents', args }), planner('Still waiting')])).toEqual([]);
    expect(state.pendingSubagentIds).toEqual(['agent-2']);
    expect(finalsOf(drain([reply('agent-2'), planner('Done')])).map(e => e.text)).toEqual(['Done']);
  });

  it('decodes compact-log kill_all and cancels stale narration', () => {
    launch('agent-1', 'agent-2');
    expect(drain([tools({ name: 'manage_subagents', args: { Action: '"kill_all"' } })])).toEqual([]);
    expect(hasAntigravityPendingTasks(state)).toBe(false);
    expect(state.provisionalFinal).toBeUndefined();
    expect(drain([planner('Canceled reviewers')]).map(e => e.text)).toEqual(['Canceled reviewers']);
  });

  it.each([
    { Action: '"kill"', ConversationIds: '[broken' },
    { Action: '"kill"', ConversationIds: 'null' },
    { Action: '"kill"', ConversationIds: '"agent-1"' },
    { Action: '"list"', ConversationIds: '["agent-1"]' },
  ])('keeps waits for malformed or non-cancel argument values: %j', args => {
    launch('agent-1');
    expect(drain([tools({ name: 'manage_subagents', args }), planner('Still waiting')])).toEqual([]);
    expect(state.pendingSubagentIds).toEqual(['agent-1']);
  });

  it('kill_all cancels stale waiting narration before allowing a fresh final', () => {
    launch('agent-1', 'agent-2');
    expect(drain([tools({ name: 'manage_subagents', args: { Action: 'kill_all' } })])).toEqual([]);
    expect(state.provisionalFinal).toBeUndefined();
    expect(hasAntigravityPendingTasks(state)).toBe(false);
    expect(drain()).toEqual([]);
    expect(drain([planner('Canceled all reviewers')]).map(e => e.text)).toEqual(['Canceled all reviewers']);
  });

  it('kill_all abandons subagent waits without clearing a separate command wait', () => {
    launch('agent-1', 'agent-2');
    drain([{ type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task' }]);
    expect(drain([tools({ name: 'manage_subagents', args: { Action: 'kill_all' } }), planner('Command still running')])).toEqual([]);
    expect(state.pendingSubagentIds).toBeUndefined();
    expect(state.hasPendingTask).toBe(true);
    expect(finalsOf(drain([reply('parent/task-1', 'Task id "parent/task-1" finished with result: code 0'), planner('Done')])).map(e => e.text)).toEqual(['Done']);
  });

  it('reminders and subagent reports cannot clear command waits; command results cannot clear subagents', () => {
    launch('agent-1', 'agent-2');
    drain([{ type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task' }]);
    for (const record of [system('Reminder: work efficiently.'), reply('agent-1', 'Task id quoted-task finished with result: earlier command result')]) {
      drain([record, planner('Waiting')]);
      expect(state.hasPendingTask).toBe(true);
    }
    expect(state.pendingSubagentIds).toEqual(['agent-2']);
    expect(finalsOf(drain([reply('parent/task-1', 'Task id "parent/task-1" was canceled with result: canceled'), planner('Waiting')]))).toEqual([]);
    expect(state.hasPendingTask).toBeUndefined();
    expect(state.pendingSubagentIds).toEqual(['agent-2']);
  });
  it.each([
    'Run the scheduled follow-up now',
    'Task id "parent/task-1" timed out',
    'Task id "parent/task-1" completed',
    'Task id "parent/task-1" was cancelled',
    // Unknown task provenance retains legacy sender-terminal behavior (fail
    // open), including text identical to the complete progress template.
    'Background task is still running; inspect the job',
    'Background command is still running after 600s: check the fleet',
  ])('accepts task sender provenance without fixed completion text: %s', content => {
    drain([
      { type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task' },
      planner('Waiting for a scheduled wakeup'),
    ]);
    expect(state.hasPendingTask).toBe(true);
    expect(finalsOf(drain([reply('parent/task-1', content)]))).toEqual([]);
    expect(state.hasPendingTask).toBeUndefined();
    expect(state.provisionalFinal).toBeUndefined();
    // No foreground tool call is needed to unlatch the wait.
    expect(drain([planner('Scheduled work complete')]).map(e => e.text)).toEqual(['Scheduled work complete']);
  });

  it.each([
    { type: 'SYSTEM_MESSAGE', content: 'Task id "build-1" finished with result: success' },
    system('Task id "build-1" completed with result: success'),
    system('[Message] task build-1 was cancelled'),
    system('[Message] task build-1 timed out'),
  ])('accepts legacy task results without sender provenance: %j', result => {
    drain([
      { type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task' },
      planner('Waiting'),
    ]);
    expect(finalsOf(drain([result]))).toEqual([]);
    expect(state.hasPendingTask).toBeUndefined();
    expect(state.provisionalFinal).toBeUndefined();
    expect(drain([planner('Done')]).map(e => e.text)).toEqual(['Done']);
  });

  it.each([false, true])('preserves a held final across unrelated system reminders (pending: %s)', pending => {
    if (pending) launch('agent-1');
    // Hold a final without asking the drainer to flush it in this tick.
    appendFileSync(path, JSON.stringify(planner('The actual final report')) + '\n');
    const held = drainAntigravityTranscript(path, offset, state);
    offset = held.newOffset;
    state = held.state;
    for (const reminder of [
      system('Reminder: work efficiently.'),
      { type: 'SYSTEM_MESSAGE', content: 'Reminder: work efficiently.' },
      system('Reminder: sample legacy output follows:\nTask id "x" finished with result: example'),
      system('Reminder: sample notification follows:\n[Message] sender=agent-1 content=quoted result'),
    ]) {
      appendFileSync(path, JSON.stringify(reminder) + '\n');
      const result = drainAntigravityTranscript(path, offset, state);
      offset = result.newOffset;
      state = result.state;
      expect(state.provisionalFinal?.text).toBe('The actual final report');
    }
    if (pending) {
      expect(drain()).toEqual([]);
      expect(state.pendingSubagentIds).toEqual(['agent-1']);
    } else {
      expect(drain().map(e => e.text)).toEqual(['The actual final report']);
    }
  });

  it.each([
    'Showing lines 1-9 of 9\n',
    'Command exited with code 0.\n\nCommand output:\n',
    'Created At: 2026-11-21T01:12:25+08:00\nCompleted At: 2026-11-21T01:13:06+08:00\nCommand output:\n',
  ])('ignores creation examples inside foreground output: %s', prefix => {
    const sample = 'Created the following subagent:\n{\n  "conversationId": "example-agent"\n}';
    expect(drain([
      tools({ name: 'read_file', args: {} }),
      { type: 'GENERIC', status: 'DONE', content: prefix + sample },
      planner('Finished inspecting the logs'),
    ]).map(e => e.text)).toEqual(['Finished inspecting the logs']);
    expect(state.pendingSubagentIds).toBeUndefined();
  });

  it('accepts a real launch with duplicated timestamp metadata', () => {
    const record = created('agent-1');
    record.content = 'Created At: 2026-11-21T01:12:25+08:00\nCompleted At: 2026-11-21T01:13:06+08:00\n' + record.content;
    expect(drain([record, planner('Waiting')])).toEqual([]);
    expect(state.pendingSubagentIds).toEqual(['agent-1']);
  });

  it('recovers a callback-less command at invoke_subagent without flushing before creation lands', () => {
    const first = drain([
      { type: 'USER_INPUT', content: query },
      { type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task' },
      { type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.\nCommand output:\nDone' },
      planner('Waiting for the command'),
    ]);
    expect(first.map(e => e.kind)).toEqual(['user']);
    expect(state).toMatchObject({ hasPendingTask: true, provisionalFinal: { text: 'Waiting for the command' } });

    // The launch recovers the legacy command wait. Its old narration must be
    // cancelled, not released before the creation record can block a flush.
    expect(drain([tools({ name: 'invoke_subagent', args: {} })])).toEqual([]);
    expect(hasAntigravityPendingTasks(state)).toBe(false);
    expect(state.provisionalFinal).toBeUndefined();

    expect(drain([created('agent-1'), planner('Waiting for the reviewer')])).toEqual([]);
    expect(state.pendingSubagentIds).toEqual(['agent-1']);
    expect(state.hasPendingTask).toBeUndefined();
    expect(finalsOf(drain([reply('agent-1'), planner('Combined final report')])).map(e => e.text))
      .toEqual(['Combined final report']);
    expectTurnStateCleared();
  });

  it('does not treat manage_subagents polling as proof that an independent command ended', () => {
    drain([
      { type: 'USER_INPUT', content: query },
      { type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task' },
      { type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.\nCommand output:\nDone' },
      created('agent-1'),
      planner('Waiting for the command and reviewer'),
      tools({ name: 'manage_subagents', args: { Action: '"list"' } }),
    ]);
    expect(state).toMatchObject({
      hasPendingTask: true,
      pendingSubagentIds: ['agent-1'],
      provisionalFinal: { text: 'Waiting for the command and reviewer' },
    });
    expect(drain()).toEqual([]);

    // The agent's reply clears only its own wait. In particular, a prior list
    // call must not have made this interim report flushable.
    expect(finalsOf(drain([reply('agent-1'), planner('Review returned; command still running')]))).toEqual([]);
    expect(state.hasPendingTask).toBe(true);
    expect(state.pendingSubagentIds).toBeUndefined();
    expect(finalsOf(drain([reply('parent/task-1'), planner('Combined final report')])).map(e => e.text))
      .toEqual(['Combined final report']);
    expectTurnStateCleared();
  });

  it('keeps a merely RUNNING command across launches and their creation results', () => {
    drain([
      { type: 'USER_INPUT', content: query },
      { type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task' },
      planner('Command is still running'),
    ]);
    expect(drain([tools({ name: 'invoke_subagent', args: {} })])).toEqual([]);
    expect(state).toMatchObject({ hasPendingTask: true });
    expect(state.hasPendingTaskResult).toBeUndefined();

    // A second launch after the first creation result must not mistake that
    // launch-specific DONE for the independent command's result.
    expect(drain([
      created('agent-1'),
      tools({ name: 'invoke_subagent', args: {} }),
      created('agent-2'),
      planner('Waiting for reviewers; command still running'),
    ])).toEqual([]);
    expect(finalsOf(drain([reply('agent-1'), planner('Waiting for second review; command still running')]))).toEqual([]);
    expect(finalsOf(drain([reply('agent-2'), planner('Review returned; command still running')]))).toEqual([]);
    expect(state.hasPendingTask).toBe(true);

    expect(finalsOf(drain([reply('parent/task-1'), planner('Combined build and review report')])).map(e => e.text))
      .toEqual(['Combined build and review report']);
    expectTurnStateCleared();
  });

  it.each(['manage_task', 'manage_subagents'])('does not use a %s poll result as launch recovery evidence', name => {
    const call = name === 'manage_subagents' ? { name, args: { Action: '"list"' } } : { name, args: {} };
    drain([
      { type: 'USER_INPUT', content: query },
      { type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task' },
      tools(call),
      { type: 'GENERIC', status: 'DONE', content: 'Polling result: task is still running' },
      planner('Command is still running'),
    ]);
    expect(drain([tools({ name: 'invoke_subagent', args: {} })])).toEqual([]);
    expect(state.hasPendingTask).toBe(true);
    expect(state.hasPendingTaskResult).toBeUndefined();

    expect(drain([created('agent-1'), planner('Waiting for reviewer; command still running')])).toEqual([]);
    expect(finalsOf(drain([reply('agent-1'), planner('Review returned; command still running')]))).toEqual([]);
    expect(finalsOf(drain([reply('parent/task-1'), planner('Combined build and review report')])).map(e => e.text))
      .toEqual(['Combined build and review report']);
    expectTurnStateCleared();
  });

  it.each(['manage_task', 'schedule', 'manage_subagents'])('ignores a reversed %s DONE/tool_call write without weakening the command wait', name => {
    const call = name === 'manage_subagents' ? { name, args: { Action: '"list"' } } : { name, args: {} };
    drain([
      { type: 'USER_INPUT', content: query },
      { type: 'GENERIC', status: 'RUNNING', step_index: 100, content: 'Tool is running as a background task' },
      { type: 'GENERIC', status: 'DONE', step_index: 3, content: 'Polling result: task is still running' },
      { ...tools(call), step_index: 2 },
      planner('Command is still running'),
      tools({ name: 'invoke_subagent', args: {} }),
      created('agent-1'),
      planner('Waiting for reviewer; command still running'),
    ]);
    expect(finalsOf(drain([reply('agent-1'), planner('Review returned; command still running')]))).toEqual([]);
    expect(state.hasPendingTask).toBe(true);
    expect(finalsOf(drain([reply('parent/task-1'), planner('Combined build and review report')])).map(e => e.text))
      .toEqual(['Combined build and review report']);
    expectTurnStateCleared();
  });

  it('keeps the logical command DONE adjacent to RUNNING across an intervening poll ERROR', () => {
    drain([
      { type: 'USER_INPUT', content: query },
      { type: 'GENERIC', status: 'RUNNING', step_index: 100, content: 'Tool is running as a background task' },
      { ...tools({ name: 'manage_task', args: {} }), step_index: 2 },
      { type: 'GENERIC', status: 'ERROR', step_index: 3, content: 'Polling failed' },
      { type: 'GENERIC', status: 'DONE', step_index: 101, content: 'Command exited with code 0.\nCommand output:\nDone' },
      planner('Waiting for the command'),
    ]);
    expect(state).toMatchObject({ hasPendingTask: true, hasPendingTaskResult: true });
    expect(drain([tools({ name: 'invoke_subagent', args: {} })])).toEqual([]);
    expect(state.hasPendingTask).toBeUndefined();

    expect(drain([created('agent-1'), planner('Waiting for the reviewer')])).toEqual([]);
    expect(finalsOf(drain([reply('agent-1'), planner('Combined final report')])).map(e => e.text))
      .toEqual(['Combined final report']);
    expectTurnStateCleared();
  });

  it('a second background RUNNING resets the prior command-result evidence before any invoke recovery', () => {
    drain([
      { type: 'USER_INPUT', content: query },
      // First command cycle: RUNNING then its adjacent DONE lands the result flag.
      { type: 'GENERIC', status: 'RUNNING', step_index: 5, content: 'Tool is running as a background task' },
      { type: 'GENERIC', status: 'DONE', step_index: 6, content: 'Command exited with code 0.\nCommand output:\nfirst' },
    ]);
    expect(state).toMatchObject({ hasPendingTask: true, hasPendingTaskResult: true, pendingTaskRunningStep: 5 });
    // A second command goes RUNNING before any SYSTEM_MESSAGE cleared the first wait.
    // Its RUNNING must discard the stale result and rebind the adjacency anchor.
    drain([
      { type: 'GENERIC', status: 'RUNNING', step_index: 8, content: 'Tool is running as a background task' },
    ]);
    expect(state.hasPendingTask).toBe(true);
    expect(state.hasPendingTaskResult).toBeUndefined();
    expect(state.pendingTaskRunningStep).toBe(8);
    // The launch must not recover on the FIRST cycle's evidence while the second
    // command is still merely RUNNING with no DONE of its own.
    expect(drain([tools({ name: 'invoke_subagent', args: {} }), planner('Waiting on the second command')])).toEqual([]);
    expect(state.hasPendingTask).toBe(true);
    expect(state.hasPendingTaskResult).toBeUndefined();
    // The second command's own adjacent DONE re-arms the narrow recovery.
    drain([{ type: 'GENERIC', status: 'DONE', step_index: 9, content: 'Command exited with code 0.\nCommand output:\nsecond' }]);
    expect(state).toMatchObject({ hasPendingTask: true, hasPendingTaskResult: true, pendingTaskRunningStep: 8 });
  });

});
