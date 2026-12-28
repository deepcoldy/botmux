import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, writeFileSync, appendFileSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ANTIGRAVITY_SHARED_TURN_OVERLAP_ERROR_CODE,
  ANTIGRAVITY_TRUNCATED_REPLY_NOTICE,
  ANTIGRAVITY_TURN_SUPERSEDED_ERROR_CODE,
  recoverAntigravityFinal,
  antigravityTurnAnsweredInTranscript,
  antigravityTurnFailedWithoutOutput,
  clearAntigravityTranscriptTurnState,
  drainAntigravityTranscript,
  drainAntigravityTranscriptForRestartScan,
  hasAntigravityPendingTasks,
  hasAntigravityTrailingSilentSentinel,
  antigravityTranscriptPath,
  findCompletedAntigravityTurnIdsPaired,
  hasAntigravityTranscriptPendingTasks,
  mapAntigravityCompactOffsetToFull,
  mapAntigravityFullOffsetToCompact,
  parseAntigravitySystemMessage,
  readVerifiedTranscriptSnapshot,
  resolveAntigravityCandidateMinByteOffset,
  resolveAntigravityTranscriptPath,
  unwrapAntigravityUserInput,
  type AntigravityNoOutputTurnOptions,
  type AntigravityTranscriptState,
} from '../src/services/antigravity-transcript.js';
import {
  ANTIGRAVITY_SCHEDULED_FRONTIER_TURN_ID,
  antigravityScheduledFrontierFromState,
  antigravityStateFromScheduledFrontier,
  readAntigravityScheduledRecovery,
  writeAntigravityScheduledRecovery,
} from '../src/services/antigravity-scheduled-recovery.js';
import { antigravityRestartTurnOpen } from '../src/services/restart-interruption.js';
import { antigravityCursorFromState, readBridgeTurnJournal, writeBridgeTurnJournal } from '../src/services/bridge-turn-journal.js';
import { readScheduledTaskAnchors, upsertScheduledTaskAnchor } from '../src/services/bridge-scheduled-anchors.js';
import { resolveFileBridgePath } from '../src/services/file-bridge-path.js';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import { resolveSessionTranscriptPath, __resetTranscriptResolverCacheForTest } from '../src/services/transcript-resolver.js';
import { bridgeSpecFor } from '../src/adapters/cli/registry.js';
import { jsonl, writeAntigravityTwoLogs } from './helpers/antigravity-two-logs.js';

let dir: string;
let path: string;

function line(obj: any): string {
  return JSON.stringify(obj) + '\n';
}

const USER_REQUEST = '帮我看下这个报错';

function userRecord(text: string, createdAt = '2026-09-29T03:00:00Z') {
  return {
    step_index: 0,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: createdAt,
    content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-09-29.\n</ADDITIONAL_METADATA>`,
  };
}

/** Continuing step: tool_calls present (content optional). */
function plannerStep(opts: { content?: string; toolCalls?: any[]; createdAt?: string; step?: number }) {
  return {
    step_index: opts.step ?? 1,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: opts.createdAt ?? '2026-09-29T03:00:10Z',
    ...(opts.content !== undefined ? { content: opts.content } : {}),
    ...(opts.toolCalls !== undefined ? { tool_calls: opts.toolCalls } : {}),
  };
}

function toolCall(name: string) {
  return { id: `call-${name}`, name, args: {} };
}

const BG_RUNNING_RECORD = {
  step_index: 100, source: 'MODEL', type: 'GENERIC', status: 'RUNNING',
  content: 'Created At: 2026-09-29T03:00:10-07:00\nTool is running as a background task with task id t-1',
};
const BG_DONE_RECORD = {
  step_index: 101, source: 'MODEL', type: 'GENERIC', status: 'DONE',
  content: 'Created At: 2026-09-29T03:00:10-07:00\nCompleted At: 2026-09-29T03:01:30-07:00\n$ bun run build\n',
};
const BG_SYSTEM_RECORD = {
  step_index: 102, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE',
  content: 'The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n<SYSTEM_MESSAGE>\n[Message] task t-1 finished with result: exited with code 0\n</SYSTEM_MESSAGE>',
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'antigravity-transcript-'));
  path = join(dir, 'transcript.jsonl');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

it('keeps a locally typed reply out of the interrupted Lark turn in adopt mode', () => {
  const queue = new CodexBridgeQueue();
  const started = '2026-09-29T03:00:00Z';
  queue.mark('om_first', 'Lark request', Date.parse(started), undefined, undefined, undefined, true);
  writeFileSync(path, line(userRecord('Lark request', started)) + line(plannerStep({ toolCalls: [toolCall('run_command')] })));
  const firstDrain = drainAntigravityTranscript(path, 0, {}, { adoptMode: true });
  queue.ingest(firstDrain.events);

  appendFileSync(path, line(userRecord('Terminal-only request', '2026-09-29T03:00:11Z'))
    + line(plannerStep({ content: 'Terminal-only reply', createdAt: '2026-09-29T03:00:12Z' })));
  const secondDrain = drainAntigravityTranscript(path, firstDrain.newOffset, firstDrain.state, {
    adoptMode: true, flushTrailingFinal: true,
  });
  queue.ingest(secondDrain.events);
  expect(queue.drainEmittable()).toEqual([expect.objectContaining({
    turnId: 'om_first', finalText: '', terminalStatus: 'ambiguous',
  })]);
});

it('ignores a local input that only shares the pending Lark input prefix', () => {
  const queue = new CodexBridgeQueue();
  const request = 'List the notes';
  const started = '2026-09-29T03:00:00Z';
  queue.mark('om_first', request, Date.parse(started), undefined, undefined, undefined, true);
  writeFileSync(path, line(userRecord(`${request} in the local folder`, started))
    + line(plannerStep({ content: 'Reply to the terminal input' }))
    + line(userRecord(request, '2026-09-29T03:00:02Z'))
    + line(plannerStep({ content: 'Reply to the Lark input' })));
  queue.ingest(drainAntigravityTranscript(path, 0, {}, { adoptMode: true, flushTrailingFinal: true }).events);
  expect(queue.drainEmittable()).toEqual([expect.objectContaining({
    turnId: 'om_first', finalText: 'Reply to the Lark input',
  })]);
});

describe('antigravityTranscriptPath', () => {
  it('builds the brain transcript path and rejects unsafe ids', () => {
    const p = antigravityTranscriptPath('abc-123_X.Y', dir);
    expect(p).toBe(join(dir, 'abc-123_X.Y', '.system_generated', 'logs', 'transcript.jsonl'));
    expect(antigravityTranscriptPath(undefined)).toBeNull();
    expect(antigravityTranscriptPath('')).toBeNull();
    expect(antigravityTranscriptPath('../escape')).toBeNull();
    expect(antigravityTranscriptPath('a/b')).toBeNull();
  });
});

describe('unwrapAntigravityUserInput', () => {
  it('unwraps the USER_REQUEST envelope, dropping ADDITIONAL_METADATA', () => {
    const rec = userRecord(USER_REQUEST);
    expect(unwrapAntigravityUserInput(rec.content)).toBe(USER_REQUEST);
  });

  it('returns raw content when a future build stops wrapping', () => {
    expect(unwrapAntigravityUserInput('plain submitted text')).toBe('plain submitted text');
  });

  it('keeps a literal close tag INSIDE the submitted payload (last marker wins)', () => {
    // The user is asking about the envelope itself: the payload legitimately
    // contains the literal close marker. indexOf would truncate at it and
    // break the turn's fingerprint; the OUTER marker must be used.
    const prompt = '帮我看看这段模板哪里错了：\n</USER_REQUEST>\n少了开头？';
    const content = `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>`;
    expect(unwrapAntigravityUserInput(content)).toBe(prompt);
  });
});

describe('drainAntigravityTranscript', () => {
  it('retains same-turn out-of-order and step-less tool progress above the explicit-input floor', () => {
    writeFileSync(path, [
      line({ ...userRecord('current request'), step_index: 5 }),
      line(plannerStep({ step: 7, content: 'STEP_SEVEN', toolCalls: [toolCall('read_file')] })),
      line(plannerStep({ step: 6, content: 'STEP_SIX_AFTER_SEVEN', toolCalls: [toolCall('read_file')] })),
      line(plannerStep({ step: 5, content: 'STEP_AT_INPUT_FLOOR', toolCalls: [toolCall('read_file')] })),
      line({
        source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-09-29T03:00:30Z',
        content: 'STEPLESS_LEGACY', tool_calls: [toolCall('read_file')],
      }),
    ].join(''));
    const r = drainAntigravityTranscript(path, 0);
    expect(r.events.filter(event => event.antigravityProgress).map(event => event.assistantMessage))
      .toEqual(['STEP_SEVEN', 'STEP_SIX_AFTER_SEVEN', 'STEP_AT_INPUT_FLOOR', 'STEPLESS_LEGACY']);
    expect(r.state.currentUserInputStep).toBe(5);
    expect(r.events.every(event => !('currentUserInputStep' in event))).toBe(true);
  });

  it('does not promote a pre-input content-only final to the successor', () => {
    const queue = new CodexBridgeQueue(() => Date.now());
    queue.mark('om_A', 'request A', 0);
    queue.mark('om_B', 'request B', 0);
    writeFileSync(path, [
      line({ ...userRecord('request A'), step_index: 0 }),
      line({ ...userRecord('request B'), step_index: 5 }),
    ].join(''));
    let drained = drainAntigravityTranscript(path, 0);
    queue.ingest(drained.events);
    queue.drainEmittable();

    appendFileSync(path, line(plannerStep({ step: 4, content: 'LATE_A_FINAL' })));
    drained = drainAntigravityTranscript(path, drained.newOffset, drained.state);
    queue.ingest(drained.events);
    const flushed = drainAntigravityTranscript(path, drained.newOffset, drained.state, { flushTrailingFinal: true });
    queue.ingest(flushed.events);
    expect(flushed.events.filter(event => event.kind === 'assistant_final')).toEqual([]);
    expect(queue.drainEmittable()).toEqual([]);

    appendFileSync(path, line(plannerStep({ step: 6, content: 'CURRENT_B_FINAL' })));
    drained = drainAntigravityTranscript(path, drained.newOffset, flushed.state);
    const currentFlush = drainAntigravityTranscript(path, drained.newOffset, drained.state, { flushTrailingFinal: true });
    queue.ingest([...drained.events, ...currentFlush.events]);
    expect(queue.drainEmittable()).toMatchObject([{ turnId: 'om_B', finalText: 'CURRENT_B_FINAL' }]);
  });

  it.each(['anonymous', 'named'] as const)('does not let a pre-input tool planner clear the successor %s background wait', kind => {
    const runningRecord = kind === 'named'
      ? { ...BG_RUNNING_RECORD, step_index: 6 }
      : {
        step_index: 6, source: 'MODEL', type: 'GENERIC', status: 'RUNNING',
        content: 'Created At: 2026-09-29T03:00:10-07:00\nTool is running as a background task',
      };
    writeFileSync(path, [
      line({ ...userRecord('request B'), step_index: 5 }),
      line(runningRecord),
      line(plannerStep({ step: 4, content: 'LATE_A_TOOL', toolCalls: [toolCall('read_file')] })),
      line(plannerStep({ step: 7, content: 'B_INTERIM_WHILE_COMMAND_RUNNING' })),
    ].join(''));
    const drained = drainAntigravityTranscript(path, 0);
    expect(hasAntigravityPendingTasks(drained.state)).toBe(true);
    const flushed = drainAntigravityTranscript(path, drained.newOffset, drained.state, { flushTrailingFinal: true });
    expect(flushed.events.filter(event => event.kind === 'assistant_final')).toEqual([]);
    expect(hasAntigravityPendingTasks(flushed.state)).toBe(true);
  });

  it('holds the content-only terminal as provisional until the quiet-tick flush', () => {
    writeFileSync(path, [
      line(userRecord(USER_REQUEST)),
      line(plannerStep({ content: 'Wait for task to complete.', toolCalls: [toolCall('shell')], step: 1 })),
      line({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: 'Created At: ...' }),
      // Empty no-tool-call planner step: model-output error precursor, NOT a final.
      line(plannerStep({ step: 3 })),
      line({ step_index: 4, source: 'SYSTEM', type: 'ERROR_MESSAGE', status: 'DONE', content: 'model output error' }),
      line(plannerStep({ content: '报错原因是 X，已修复。', toolCalls: [toolCall('edit')], step: 5, createdAt: '2026-09-29T03:00:20Z' })),
      line({ step_index: 6, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'tool output' }),
      line(plannerStep({ content: '修好了，重跑即可。', step: 7, createdAt: '2026-09-29T03:00:30Z' })),
      line({ step_index: 8, source: 'SYSTEM', type: 'CHECKPOINT', status: 'DONE' }),
    ].join(''));

    const r = drainAntigravityTranscript(path, 0);
    // Progress may be emitted, but the final is held (CHECKPOINT does not cancel it).
    expect(r.events.filter(e => !e.antigravityProgress).map(e => e.kind)).toEqual(['user']);
    expect(r.events.filter(e => e.antigravityProgress).map(e => e.assistantMessage))
      .toEqual(['Wait for task to complete.', '报错原因是 X，已修复。']);
    expect(r.events[0].text).toBe(USER_REQUEST);
    expect(r.events[0].timestampMs).toBe(Date.parse('2026-09-29T03:00:00Z'));
    expect(r.state.provisionalFinal?.text).toBe('修好了，重跑即可。');
    expect(r.state.provisionalFinal?.timestampMs).toBe(Date.parse('2026-09-29T03:00:30Z'));
    expect(r.pendingTail).toBe('');
    expect(r.newOffset).toBe(require('node:fs').statSync(path).size);

    // Quiet-tick flush at a settled offset releases exactly one final.
    const flushed = drainAntigravityTranscript(path, r.newOffset, r.state, { flushTrailingFinal: true });
    expect(flushed.events.map(e => `${e.kind}:${e.text}`)).toEqual(['assistant_final:修好了，重跑即可。']);
    expect(flushed.state.provisionalFinal).toBeUndefined();
  });

  it('releases the prior held final when the next USER_INPUT arrives', () => {
    writeFileSync(path, line(userRecord('第一问')));
    let r = drainAntigravityTranscript(path, 0);
    expect(r.events).toHaveLength(1);
    const off1 = r.newOffset;

    appendFileSync(path, [
      line(plannerStep({ content: '答案一', step: 1 })),
      line(userRecord('第二问', '2026-09-29T04:00:00Z')),
    ].join(''));
    r = drainAntigravityTranscript(path, off1, r.state);
    expect(r.events.map(e => `${e.kind}:${e.text}`)).toEqual([
      'assistant_final:答案一',
      'user:第二问',
    ]);

    appendFileSync(path, line(plannerStep({ content: '答案二', step: 3, createdAt: '2026-09-29T04:00:05Z' })));
    r = drainAntigravityTranscript(path, r.newOffset, r.state);
    // Turn 2's final is provisional again — held, not emitted.
    expect(r.events).toHaveLength(0);
    expect(r.state.provisionalFinal?.text).toBe('答案二');
  });

  it('quiet confirmation cannot flush a newer candidate written during the viewport probe', () => {
    writeFileSync(path, line(userRecord('跑构建')) + line(plannerStep({ content: '第一段', step: 1 })));
    const first = drainAntigravityTranscript(path, 0);
    const candidate = first.state.provisionalFinal!;
    const expectedTrailingFinal = { uuid: candidate.uuid, offset: first.newOffset };
    appendFileSync(path, line(plannerStep({ content: '第二段', step: 2 })));
    const changed = drainAntigravityTranscript(path, first.newOffset, first.state, {
      flushTrailingFinal: true, expectedTrailingFinal,
    });
    expect(changed.events).toEqual([]);
    expect(changed.state.provisionalFinal?.text).toBe('第二段');
    const next = drainAntigravityTranscript(path, changed.newOffset, changed.state, {
      flushTrailingFinal: true,
      expectedTrailingFinal: { uuid: changed.state.provisionalFinal!.uuid, offset: changed.newOffset },
    });
    expect(next.events).toMatchObject([{ kind: 'assistant_final', text: '第二段' }]);
  });

  it('cancels a held candidate when the planner wakes and runs more tools (background-task shape)', () => {
    writeFileSync(path, [
      line(userRecord('跑下构建')),
      line(plannerStep({ content: 'Wait for task `build-1` to finish.', toolCalls: [toolCall('shell')], step: 1 })),
      line({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: 'Created At: ...' }),
      // The background shell returns while the TUI is back at the ready
      // marker: this content-only step is the interim narration, which the
      // old drainer mistook for the final.
      line(plannerStep({ content: 'Wait for task `build-1` to finish.', step: 3, createdAt: '2026-09-29T03:00:20Z' })),
      // Task completion wakes the planner (stop-hook/message SYSTEM_MESSAGE)…
      line({ step_index: 4, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE',
        content: 'Task id "build-1" finished with result: success' }),
      // …and it continues with more tool calls.
      line(plannerStep({ content: 'Build green, checking artifacts.', toolCalls: [toolCall('read')], step: 5, createdAt: '2026-09-29T03:00:25Z' })),
      line({ step_index: 6, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'artifact list' }),
      line(plannerStep({ content: '构建通过，产物已就绪。', step: 7, createdAt: '2026-09-29T03:00:30Z' })),
    ].join(''));

    const r = drainAntigravityTranscript(path, 0);
    expect(r.events.filter(e => !e.antigravityProgress && !e.antigravityBackgroundProgress).map(e => e.kind)).toEqual(['user']);
    // The interim "Wait…" must NOT survive as provisionalFinal; only the real final is held,
    // while the pre-wakeup candidate is preserved as non-terminal background progress.
    expect(r.events.filter(e => e.antigravityBackgroundProgress).map(e => e.assistantMessage)).toEqual([
      'Wait for task `build-1` to finish.',
    ]);
    expect(r.state.provisionalFinal?.text).toBe('构建通过，产物已就绪。');
  });

  it('cancels a held candidate when a GENERIC tool-output record follows it', () => {
    writeFileSync(path, [
      line(userRecord('q')),
      line(plannerStep({ content: '像是收尾但其实还要收工具结果', step: 1 })),
      line({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'tool result' }),
    ].join(''));
    const r = drainAntigravityTranscript(path, 0);
    expect(r.state.provisionalFinal).toBeUndefined();
  });

  it('holds a provisional final from a complete EOF object without a trailing newline', () => {
    writeFileSync(path, line(userRecord('问题')));
    let r = drainAntigravityTranscript(path, 0);
    const off = r.newOffset;
    appendFileSync(path, JSON.stringify(plannerStep({ content: '答案', step: 1 }))); // no \n
    r = drainAntigravityTranscript(path, off, r.state);
    expect(r.events).toHaveLength(0);
    expect(r.state.provisionalFinal?.text).toBe('答案');
    expect(r.newOffset).toBe(require('node:fs').statSync(path).size);
    expect(r.pendingTail).toBe('');

    // Half-written next line must stay pending and produce no event.
    appendFileSync(path, '\n{"step_index":2,"type":"PLANNER_RESPONSE","content":"还在写');
    r = drainAntigravityTranscript(path, r.newOffset, r.state);
    expect(r.events).toHaveLength(0);
    expect(r.state.provisionalFinal?.text).toBe('答案');
    expect(r.pendingTail).toContain('还在写');
    expect(r.newOffset).toBe(require('node:fs').statSync(path).size - Buffer.byteLength(r.pendingTail, 'utf8'));
  });

  it('holds a pending background task: the quiet flush is refused until the completion SYSTEM_MESSAGE', () => {
    writeFileSync(path, [
      line(userRecord('跑下构建')),
      line(plannerStep({ content: 'Wait for task `b-1` to finish.', toolCalls: [toolCall('manage_task')], step: 1 })),
      line(BG_RUNNING_RECORD),
      // The TUI is back at the ready composer while the task runs.
      line(plannerStep({ content: 'Wait for task `b-1` to finish.', step: 2, createdAt: '2026-09-29T03:00:11Z' })),
    ].join(''));

    let r = drainAntigravityTranscript(path, 0);
    expect(r.events.filter(e => !e.antigravityProgress).map(e => e.kind)).toEqual(['user']);
    expect(r.state.provisionalFinal?.text).toBe('Wait for task `b-1` to finish.');
    expect(r.state.hasPendingTask).toBe(true);

    // Screen quiet + unchanged offset is NOT enough: the flush must be refused
    // while the transcript proves a task is outstanding.
    r = drainAntigravityTranscript(path, r.newOffset, r.state, { flushTrailingFinal: true });
    expect(r.events).toHaveLength(0);
    expect(r.state.provisionalFinal?.text).toBe('Wait for task `b-1` to finish.');
    expect(r.state.hasPendingTask).toBe(true);

    // The tool result lands (DONE) — the task is still outstanding until the
    // SYSTEM_MESSAGE wake-up.
    appendFileSync(path, line(BG_DONE_RECORD));
    r = drainAntigravityTranscript(path, r.newOffset, r.state);
    expect(r.events).toHaveLength(0);
    expect(r.state.hasPendingTask).toBe(true);
    expect(r.state.provisionalFinal).toBeUndefined();

    // Wake-up clears the wait; the planner continues with tools, then gives
    // the real final.
    appendFileSync(path, [
      line(BG_SYSTEM_RECORD),
      line(plannerStep({ content: '构建绿了，检查产物。', toolCalls: [toolCall('read')], step: 103, createdAt: '2026-09-29T03:01:31Z' })),
      line(plannerStep({ content: '构建通过，产物已就绪。', step: 104, createdAt: '2026-09-29T03:01:40Z' })),
    ].join(''));
    r = drainAntigravityTranscript(path, r.newOffset, r.state);
    expect(r.events.filter(e => !e.antigravityProgress)).toHaveLength(0);
    expect(r.state.hasPendingTask).toBeUndefined();
    expect(r.state.provisionalFinal?.text).toBe('构建通过，产物已就绪。');

    // NOW the quiet flush releases the real answer.
    r = drainAntigravityTranscript(path, r.newOffset, r.state, { flushTrailingFinal: true });
    expect(r.events.map(e => `${e.kind}:${e.text}`)).toEqual(['assistant_final:构建通过，产物已就绪。']);
  });

  it('latches a pending task from a RUNNING background GENERIC even without the manage_task tool name', () => {
    writeFileSync(path, [
      line(userRecord('q')),
      line(plannerStep({ content: '稍等后台任务', step: 1 })),
      line(BG_RUNNING_RECORD),
    ].join(''));
    const r = drainAntigravityTranscript(path, 0);
    expect(r.state.provisionalFinal?.text).toBe('稍等后台任务');
    expect(r.state.hasPendingTask).toBe(true);
    const flushed = drainAntigravityTranscript(path, r.newOffset, r.state, { flushTrailingFinal: true });
    expect(flushed.events).toHaveLength(0);
  });

  it('clears a pending task when the planner resumes with a FOREGROUND tool call without any SYSTEM_MESSAGE', () => {
    // Observed in real logs: agy sometimes finishes a background task with
    // only a GENERIC DONE (no SYSTEM_MESSAGE) and immediately continues with
    // an ordinary tool call. Without this clear the real final would be held
    // forever behind hasPendingTask.
    writeFileSync(path, [
      line(userRecord('跑下发布评估')),
      line(plannerStep({ content: 'No tools called; waiting for task notification.', toolCalls: [toolCall('manage_task')], step: 1 })),
      line(BG_DONE_RECORD),
      line(plannerStep({ content: '结果回来了，整理结论。', toolCalls: [toolCall('shell')], step: 103, createdAt: '2026-09-29T03:01:31Z' })),
      line({ step_index: 104, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'git log output' }),
      line(plannerStep({ content: '评估完成，今日无待发版提交。', step: 105, createdAt: '2026-09-29T03:01:40Z' })),
    ].join(''));
    let r = drainAntigravityTranscript(path, 0);
    expect(r.events.filter(e => !e.antigravityProgress).map(e => e.kind)).toEqual(['user']);
    expect(r.state.hasPendingTask).toBeUndefined();
    expect(r.state.provisionalFinal?.text).toBe('评估完成，今日无待发版提交。');
    r = drainAntigravityTranscript(path, r.newOffset, r.state, { flushTrailingFinal: true });
    expect(r.events.map(e => e.kind)).toEqual(['assistant_final']);
  });

  it('keeps the pending flag across an OUT-OF-ORDER task poll tool_call (real build/review wait shape)', () => {
    // Real logs write the GENERIC RUNNING record and the launch/poll
    // PLANNER_RESPONSE out of step_index order: the RUNNING line lands BEFORE
    // the manage_task/schedule tool_call line even though its step is higher.
    // Clearing pending on every PLANNER tool_call dropped the flag right after
    // it was latched, so the subsequent "Waiting for build" final was flushable
    // ~63% of the time (90 real turns). Only FOREGROUND tools may clear it.
    writeFileSync(path, [
      line(userRecord('跑下构建')),
      line(BG_RUNNING_RECORD),                                   // physical: RUNNING first
      line(plannerStep({ toolCalls: [toolCall('schedule')], step: 1 })), // then the poll call
      line(plannerStep({ content: 'Waiting for `bun run build` to finish.', step: 2, createdAt: '2026-09-29T03:00:11Z' })),
    ].join(''));
    let r = drainAntigravityTranscript(path, 0);
    expect(r.events.filter(e => !e.antigravityProgress).map(e => e.kind)).toEqual(['user']);
    expect(r.state.provisionalFinal?.text).toContain('bun run build');
    expect(r.state.hasPendingTask).toBe(true);
    // A neutral CHECKPOINT arriving later grows the file but must not clear
    // the flag — exercises the trailing (file-grew) flush branch, which must
    // refuse just like the unchanged-offset branch.
    appendFileSync(path, line({ step_index: 200, source: 'MODEL', type: 'CHECKPOINT', status: 'DONE' }));
    r = drainAntigravityTranscript(path, r.newOffset, r.state, { flushTrailingFinal: true });
    expect(r.events).toHaveLength(0);
    expect(r.state.hasPendingTask).toBe(true);
    expect(r.state.provisionalFinal?.text).toContain('bun run build');
  });

  it('a schedule/manage_task poll call without a prior RUNNING does NOT latch (name alone never sets pending)', () => {
    writeFileSync(path, [
      line(userRecord('q')),
      line(plannerStep({ toolCalls: [toolCall('manage_task')], step: 1 })),
      line(BG_DONE_RECORD),
      line(plannerStep({ content: '同步查完，没有在跑的任务，结论如下。', step: 2, createdAt: '2026-09-29T03:00:20Z' })),
    ].join(''));
    const r = drainAntigravityTranscript(path, 0);
    expect(r.state.hasPendingTask).toBeUndefined();
    expect(r.state.provisionalFinal?.text).toContain('结论如下');
    const flushed = drainAntigravityTranscript(path, r.newOffset, r.state, { flushTrailingFinal: true });
    expect(flushed.events.map(e => e.kind)).toEqual(['assistant_final']);
  });

  it('releases the real final when the planner wraps up with foreground tools and NO wake-up SYSTEM_MESSAGE (session 098f4ab3 shape)', () => {
    // The failure mode of "PLANNER tool_calls never clears pending": a task
    // goes RUNNING, the model polls with view_file/manage_task, then produces a
    // substantial final with no completion SYSTEM_MESSAGE and no next user
    // turn. A foreground tool (view_file) must clear pending; later poll-only
    // calls must not re-latch (no new RUNNING), so the real final flushes.
    writeFileSync(path, [
      line(userRecord('做个发版评估')),
      line(BG_RUNNING_RECORD),
      line(plannerStep({ content: 'No tools called; waiting for task notification.', toolCalls: [toolCall('view_file')], step: 46, createdAt: '2026-09-29T03:00:12Z' })),
      line(BG_DONE_RECORD),
      line(plannerStep({ toolCalls: [toolCall('manage_task')], step: 48, createdAt: '2026-09-29T03:00:14Z' })),
      line(plannerStep({ content: 'No tools called; waiting for task notification.', toolCalls: [toolCall('view_file')], step: 50, createdAt: '2026-09-29T03:00:16Z' })),
      line(plannerStep({ content: '已完成发版评估：最新 Tag v3.30.0，待发版 2 个，建议 v3.31.0。', step: 54, createdAt: '2026-09-29T03:01:40Z' })),
    ].join(''));
    const r = drainAntigravityTranscript(path, 0);
    expect(r.events.filter(e => !e.antigravityProgress).map(e => e.kind)).toEqual(['user']);
    expect(r.state.hasPendingTask).toBeUndefined();
    expect(r.state.provisionalFinal?.text).toContain('v3.31.0');
    const flushed = drainAntigravityTranscript(path, r.newOffset, r.state, { flushTrailingFinal: true });
    expect(flushed.events.map(e => `${e.kind}:${e.text}`)).toEqual(['assistant_final:已完成发版评估：最新 Tag v3.30.0，待发版 2 个，建议 v3.31.0。']);
  });

  it('a mixed tool_calls batch (poll tool + any foreground tool) clears pending like a foreground tool', () => {
    writeFileSync(path, [
      line(userRecord('q')),
      line({ ...BG_RUNNING_RECORD, content: 'Created At: ...\nTool is running as a background task\n' }),
      line(plannerStep({ toolCalls: [toolCall('manage_task'), toolCall('run_command')], step: 3, createdAt: '2026-09-29T03:00:12Z' })),
      line(plannerStep({ content: '前台命令拿到结果，收尾答复。', step: 4, createdAt: '2026-09-29T03:00:20Z' })),
    ].join(''));
    const r = drainAntigravityTranscript(path, 0);
    expect(r.state.hasPendingTask).toBeUndefined();
    expect(r.state.provisionalFinal?.text).toContain('收尾答复');
  });

  it('a SYSTEM_MESSAGE alone cancels a candidate and clears the pending flag (no following tools)', () => {
    writeFileSync(path, [
      line(userRecord('q')),
      line(plannerStep({ content: '看似收尾', step: 1 })),
      line(BG_SYSTEM_RECORD),
    ].join(''));
    const r = drainAntigravityTranscript(path, 0);
    expect(r.events.filter(e => !e.antigravityProgress && !e.antigravityBackgroundProgress).map(e => e.kind)).toEqual(['user']);
    expect(r.events.filter(e => e.antigravityBackgroundProgress).map(e => e.assistantMessage)).toEqual(['看似收尾']);
    expect(r.state.provisionalFinal).toBeUndefined();
    expect(r.state.hasPendingTask).toBeUndefined();
  });

  it('preserves a held answer on an ignored-daemon wakeup that preempts a timer (daemon callback branch)', () => {
    // The ignoredDaemonCompletion branch only emits the preservation event when
    // the callback also settles a preemptible timer (settledCount > 0); seed
    // the folded state at that exact interleaving.
    const daemonSender = 'conv-d/task-daemon7';
    const timerId = 'conv-d/task-timer196';
    const heldText = 'daemon 回调到达前模型已输出的完整结论，包含关键结果。';
    const daemonWake = {
      step_index: 198,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: '2026-12-08T10:00:10Z',
      content: [
        'The following is a <SYSTEM_MESSAGE> not actually sent by the user.',
        '',
        '<SYSTEM_MESSAGE>',
        `[Message] timestamp=2026-12-08T10:00:10Z sender=${daemonSender} priority=MESSAGE_PRIORITY_HIGH content=daemon watcher callback preempts the one-shot timer`,
        '</SYSTEM_MESSAGE>',
      ].join('\n'),
    };
    writeFileSync(path, line(daemonWake));
    const seeded: AntigravityTranscriptState = {
      ignoredDaemonTaskIds: [daemonSender],
      pendingTaskIds: [timerId],
      taskRuns: [{ taskId: timerId, runningStep: 196, timerCondition: { kind: 'any' } }],
      provisionalFinal: {
        uuid: 'held-conclusion-uuid',
        timestampMs: 1_796_000_000_000,
        kind: 'assistant_final',
        text: heldText,
      },
    };
    const r = drainAntigravityTranscript(path, 0, seeded);
    const preserved = r.events.filter(e => e.antigravityBackgroundProgress);
    expect(preserved).toHaveLength(1);
    expect(preserved[0]).toMatchObject({
      uuid: 'held-conclusion-uuid',
      kind: 'cot',
      text: '',
      assistantMessage: heldText,
    });
    expect(r.events.some(e => e.kind === 'assistant_final')).toBe(false);
    // The wakeup clears the held candidate from folded state and settles the
    // preempted timer; the ignored daemon id itself is retained.
    expect(r.state.provisionalFinal).toBeUndefined();
    expect(r.state.pendingTaskIds).toBeUndefined();
    expect(r.state.ignoredDaemonTaskIds).toEqual([daemonSender]);
    expect(r.state.pendingWakeupSignals?.some(s => s.sender === daemonSender && s.step === 198)).toBe(true);
  });

  it('newest content-only step wins and replaces the earlier held candidate', () => {
    writeFileSync(path, [
      line(userRecord('q')),
      line(plannerStep({ content: '第一版结论', step: 1 })),
      line(plannerStep({ content: '修正后的结论', step: 2, createdAt: '2026-09-29T03:00:30Z' })),
    ].join(''));
    const r = drainAntigravityTranscript(path, 0);
    expect(r.events.filter(e => !e.antigravityProgress).map(e => e.kind)).toEqual(['user']);
    expect(r.state.provisionalFinal?.text).toBe('修正后的结论');
  });

  it('treats an empty tool_calls array with content as a candidate terminal', () => {
    writeFileSync(path, [
      line(userRecord('问题')),
      line(plannerStep({ content: '中间叙述', toolCalls: [toolCall('shell')], step: 1 })),
      // Defensive: some model/SDK build could emit [] instead of omitting the
      // field on the content-only terminal step.
      line(plannerStep({ content: '最终答案', toolCalls: [], step: 2, createdAt: '2026-09-29T03:00:30Z' })),
    ].join(''));
    const r = drainAntigravityTranscript(path, 0);
    expect(r.events.filter(e => !e.antigravityProgress).map(e => e.kind)).toEqual(['user']);
    expect(r.state.provisionalFinal?.text).toBe('最终答案');
  });

  it('ignores non-USER_EXPLICIT user records (MODEL/SYSTEM source) and shrunken files', () => {
    writeFileSync(path, [
      line({ ...userRecord('真用户'), source: 'USER_EXPLICIT' }),
      line({ ...userRecord('模型塞进来的'), source: 'MODEL' }),
      line({ ...userRecord('系统塞进来的'), source: 'SYSTEM' }),
    ].join(''));
    const r1 = drainAntigravityTranscript(path, 0);
    expect(r1.events.map(e => `${e.kind}:${e.text}`)).toEqual(['user:真用户']);

    // Offset past EOF (rotated/replaced file): do not replay from zero.
    const r2 = drainAntigravityTranscript(path, r1.newOffset + 100, r1.state);
    expect(r2.events).toHaveLength(0);
    expect(r2.newOffset).toBe(r1.newOffset + 100);
  });
});

describe('transcript_full.jsonl vs the compact transcript.jsonl', () => {
  const CID = '00000000-0000-4000-8000-000000000025';
  let home: string;
  let savedHome: string | undefined;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'antigravity-two-logs-'));
    savedHome = process.env.HOME;
    process.env.HOME = home;
  });

  afterEach(() => {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    rmSync(home, { recursive: true, force: true });
  });

  const brainDir = (): string => join(home, '.gemini', 'antigravity-cli', 'brain');

  /** The worker's own path: resolveFileBridgePath → antigravity bridge spec
   *  locate, then the spec's drain with the quiet-tick flush. */
  function harvestFinal(): { path: string; final: string | undefined } {
    const path = resolveFileBridgePath('antigravity', { sessionId: CID });
    expect(path).toBeDefined();
    const spec = bridgeSpecFor('antigravity')!;
    const r = spec.drain(path!, 0, { adoptMode: false, state: undefined, flushTrailingFinal: true });
    return { path: path!, final: r.events.find(e => e.kind === 'assistant_final')?.text };
  }

  it('harvests the complete final reply from the full log, not the head/tail the compact log kept', () => {
    const logs = writeAntigravityTwoLogs(brainDir(), CID);
    const { path, final } = harvestFinal();
    expect(path).toBe(logs.fullPath);
    expect(final).toBe(logs.finalText);
    expect(final).toContain(logs.middleSentinel);
    expect(final).not.toContain(ANTIGRAVITY_TRUNCATED_REPLY_NOTICE);
  });

  it('leaves the model-facing "truncated" text inside full-log tool records alone', () => {
    const logs = writeAntigravityTwoLogs(brainDir(), CID);
    // steps 12/13/14 still say "truncated" in the full log: that is what the
    // model itself saw (agy's middle-cut tool output, a printing command), not
    // log truncation — the user turn and final are unaffected.
    const r = drainAntigravityTranscript(logs.fullPath, 0, {}, { flushTrailingFinal: true });
    expect(r.events.map(e => e.kind)).toEqual(['user', 'assistant_final']);
    expect(r.events[0].text).toBe(logs.userRequest);
    expect(r.events[1].text).toBe(logs.finalText);
  });

  it('falls back to the compact log without a full one, and says the reply was cut', () => {
    const logs = writeAntigravityTwoLogs(brainDir(), CID, { withFull: false });
    const { path, final } = harvestFinal();
    expect(path).toBe(logs.compactPath);
    expect(final).toBe(`${logs.compactRecords[25].content}\n\n${ANTIGRAVITY_TRUNCATED_REPLY_NOTICE}`);
    expect(final).not.toContain(logs.middleSentinel);
  });

  it('adds no notice to a compact-log final that was not cut', () => {
    writeFileSync(path, line(userRecord('问题')) + line(plannerStep({ content: '短答案', step: 1 })));
    const r = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
    expect(r.events.at(-1)?.text).toBe('短答案');
  });

  it('resolves full first, then compact, then nothing, through the caller path map', () => {
    expect(resolveAntigravityTranscriptPath(CID, { brainDir: brainDir() })).toBeNull();
    const logs = writeAntigravityTwoLogs(brainDir(), CID, { withFull: false });
    expect(resolveAntigravityTranscriptPath(CID, { brainDir: brainDir() })).toBe(logs.compactPath);
    writeFileSync(logs.fullPath, jsonl(logs.fullRecords));
    expect(resolveAntigravityTranscriptPath(CID, { brainDir: brainDir() })).toBe(logs.fullPath);
    expect(resolveAntigravityTranscriptPath('../escape', { brainDir: brainDir() })).toBeNull();
    const overlay = join(home, 'overlay');
    const mapped = resolveAntigravityTranscriptPath(CID, { brainDir: brainDir(), mapPath: p => p.replace(home, overlay) });
    expect(mapped).toBeNull();
  });

  it('points the session transcript resolver (Insight, todo, usage readers) at the full log too', () => {
    __resetTranscriptResolverCacheForTest();
    const logs = writeAntigravityTwoLogs(brainDir(), CID, { withFull: false });
    const query = { cliId: 'antigravity' as const, sessionId: 'botmux-sid-agy-full', cliSessionId: CID };
    expect(resolveSessionTranscriptPath(query)).toEqual({ path: logs.compactPath, kind: 'antigravity' });
    writeFileSync(logs.fullPath, jsonl(logs.fullRecords));
    expect(resolveSessionTranscriptPath(query)).toEqual({ path: logs.fullPath, kind: 'antigravity' });
  });

  it('drains the full log incrementally — uneven chunked growth — to exactly the one-shot events', () => {
    const logs = writeAntigravityTwoLogs(brainDir(), CID);
    const oneShot = drainAntigravityTranscript(logs.fullPath, 0, {}, { flushTrailingFinal: true });
    const bytes = Buffer.from(jsonl(logs.fullRecords), 'utf8');
    const growing = join(home, 'growing.jsonl');
    writeFileSync(growing, '');
    let offset = 0;
    let state: AntigravityTranscriptState = {};
    const texts: string[] = [];
    // Uneven appends that split records (and multi-byte characters) mid-way.
    for (let at = 0; at < bytes.length;) {
      const next = Math.min(bytes.length, at + 997);
      appendFileSync(growing, bytes.subarray(at, next));
      at = next;
      const r = drainAntigravityTranscript(growing, offset, state);
      offset = r.newOffset;
      state = r.state;
      texts.push(...r.events.map(e => `${e.kind}:${e.text}`));
    }
    const flushed = drainAntigravityTranscript(growing, offset, state, { flushTrailingFinal: true });
    texts.push(...flushed.events.map(e => `${e.kind}:${e.text}`));
    expect(offset).toBe(bytes.length);
    expect(texts).toEqual(oneShot.events.map(e => `${e.kind}:${e.text}`));
  });

  it('maps every compact record boundary to the same record boundary of the full log', () => {
    const logs = writeAntigravityTwoLogs(brainDir(), CID);
    let compactOffset = 0;
    let fullOffset = 0;
    expect(mapAntigravityCompactOffsetToFull(logs.compactPath, 0, logs.fullPath)).toBe(0);
    for (let i = 0; i < logs.fullRecords.length; i++) {
      compactOffset += Buffer.byteLength(jsonl([logs.compactRecords[i]]));
      fullOffset += Buffer.byteLength(jsonl([logs.fullRecords[i]]));
      expect(mapAntigravityCompactOffsetToFull(logs.compactPath, compactOffset, logs.fullPath)).toBe(fullOffset);
    }
  });

  it('continues on the full log after a compact read with no record lost or repeated', () => {
    const logs = writeAntigravityTwoLogs(brainDir(), CID);
    // A bind made before agy created the full log has consumed records 0–11
    // of the compact file; the move must resume at record 12 of the full file.
    const compactPrefix = join(home, 'compact-prefix.jsonl');
    writeFileSync(compactPrefix, jsonl(logs.compactRecords.slice(0, 12)));
    const head = drainAntigravityTranscript(compactPrefix, 0);
    expect(head.events.map(e => e.kind)).toEqual(['user']);
    const mapped = mapAntigravityCompactOffsetToFull(logs.compactPath, head.newOffset, logs.fullPath);
    expect(mapped).toBe(Buffer.byteLength(jsonl(logs.fullRecords.slice(0, 12))));
    const rest = drainAntigravityTranscript(logs.fullPath, mapped!, head.state, { flushTrailingFinal: true });
    expect([...head.events, ...rest.events].map(e => `${e.kind}:${e.text}`))
      .toEqual([`user:${logs.userRequest}`, `assistant_final:${logs.finalText}`]);
    expect(rest.newOffset).toBe(Buffer.byteLength(jsonl(logs.fullRecords)));
  });

  it('refuses to map while the full log trails, or when the records disagree', () => {
    const logs = writeAntigravityTwoLogs(brainDir(), CID);
    const compactAll = Buffer.byteLength(jsonl(logs.compactRecords));
    // agy writes the full line a few ms after the compact one.
    writeFileSync(logs.fullPath, jsonl(logs.fullRecords.slice(0, 25)) + JSON.stringify(logs.fullRecords[25]).slice(0, 40));
    expect(mapAntigravityCompactOffsetToFull(logs.compactPath, compactAll, logs.fullPath)).toBeUndefined();
    writeFileSync(logs.fullPath, jsonl(logs.fullRecords.slice(0, 24)) + jsonl([{ ...logs.fullRecords[25], step_index: 99 }]));
    expect(mapAntigravityCompactOffsetToFull(logs.compactPath, Buffer.byteLength(jsonl(logs.compactRecords.slice(0, 25))), logs.fullPath)).toBeUndefined();
    rmSync(logs.fullPath);
    expect(mapAntigravityCompactOffsetToFull(logs.compactPath, compactAll, logs.fullPath)).toBeUndefined();
  });

  it('refuses to map from a compact log that was truncated or replaced under the consumed offset', () => {
    const logs = writeAntigravityTwoLogs(brainDir(), CID);
    const consumed = Buffer.byteLength(jsonl(logs.compactRecords.slice(0, 5)));
    expect(mapAntigravityCompactOffsetToFull(logs.compactPath, consumed, logs.fullPath))
      .toBe(Buffer.byteLength(jsonl(logs.fullRecords.slice(0, 5))));
    // Cut back to one record: mapping would land after record 1 of the full
    // log and replay records 2–5 as new.
    writeFileSync(logs.compactPath, jsonl(logs.compactRecords.slice(0, 1)));
    expect(mapAntigravityCompactOffsetToFull(logs.compactPath, consumed, logs.fullPath)).toBeUndefined();
    // Emptied: mapping would land at byte 0 and replay the whole conversation.
    writeFileSync(logs.compactPath, '');
    expect(mapAntigravityCompactOffsetToFull(logs.compactPath, consumed, logs.fullPath)).toBeUndefined();
    // Same length again but only blank lines before the offset: no record boundary.
    writeFileSync(logs.compactPath, '\n'.repeat(consumed));
    expect(mapAntigravityCompactOffsetToFull(logs.compactPath, consumed, logs.fullPath)).toBeUndefined();
  });

  it('refuses when the compact log is cut between the size probe and the scan', async () => {
    const logs = writeAntigravityTwoLogs(brainDir(), CID);
    const consumed = Buffer.byteLength(jsonl(logs.compactRecords.slice(0, 5)));
    // The on-disk compact log still holds all consumed records, so the stat
    // size probe passes; the scanner is redirected at a cut copy holding only
    // the first three records. This is exactly the window between statSync
    // and the scan opening: without re-checking the bytes actually read, the
    // mapper would count three records and resume on the full log after
    // record 3, replaying records 4–5.
    const cutPath = join(logs.logsDir, 'transcript.cut.jsonl');
    writeFileSync(cutPath, jsonl(logs.compactRecords.slice(0, 3)));
    const cursor = await import('../src/services/jsonl-cursor.js');
    const realScan = cursor.scanJsonlFromOffset;
    const scan = vi.spyOn(cursor, 'scanJsonlFromOffset');
    scan.mockImplementation((p, from, opts) =>
      p === logs.compactPath ? realScan(cutPath, from, opts) : realScan(p, from, opts));
    try {
      expect(mapAntigravityCompactOffsetToFull(logs.compactPath, consumed, logs.fullPath)).toBeUndefined();
    } finally {
      scan.mockRestore();
    }
    // Once the scan reaches the consumed frontier again, it maps normally.
    expect(mapAntigravityCompactOffsetToFull(logs.compactPath, consumed, logs.fullPath))
      .toBe(Buffer.byteLength(jsonl(logs.fullRecords.slice(0, 5))));
  });

  it('refuses to map when the full log does not start at the same first record', () => {
    const logs = writeAntigravityTwoLogs(brainDir(), CID);
    // A full log that began mid-conversation can still agree on the N-th
    // record by coincidence of shape; the first record anchors it.
    const shifted = [{ ...logs.fullRecords[0], step_index: 40 }, ...logs.fullRecords.slice(1)];
    writeFileSync(logs.fullPath, jsonl(shifted));
    const consumed = Buffer.byteLength(jsonl(logs.compactRecords.slice(0, 12)));
    expect(mapAntigravityCompactOffsetToFull(logs.compactPath, consumed, logs.fullPath)).toBeUndefined();
  });

  it('maps a consumed final record that has no trailing newline yet', () => {
    const logs = writeAntigravityTwoLogs(brainDir(), CID);
    const compactText = jsonl(logs.compactRecords).replace(/\n$/, '');
    writeFileSync(logs.compactPath, compactText);
    const consumed = drainAntigravityTranscript(logs.compactPath, 0).newOffset;
    expect(consumed).toBe(Buffer.byteLength(compactText));
    expect(mapAntigravityCompactOffsetToFull(logs.compactPath, consumed, logs.fullPath))
      .toBe(Buffer.byteLength(jsonl(logs.fullRecords)));
  });
});

describe('hasAntigravityTranscriptPendingTasks & multi-task/daemon tracking', () => {
  const convId = 'dcffa83d-6bba-459d-bcf2-aa180e6ff6a2';
  const taskRunning = (step: number, taskId: string, desc = 'bytedcli env service upgrade-tce') => ({
    step_index: step,
    source: 'MODEL',
    type: 'GENERIC',
    status: 'RUNNING',
    content: `Created At: 2026-11-23T20:37:40+08:00\nTool is running as a background task with task id: ${taskId}\nTask Description: ${desc}\n`,
  });
  const taskDoneMsg = (step: number, taskId: string, text = `Task id "${taskId}" finished with result: code 0`) => ({
    step_index: step,
    source: 'SYSTEM',
    type: 'SYSTEM_MESSAGE',
    status: 'DONE',
    content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-23T12:38:02Z sender=${taskId} priority=MESSAGE_PRIORITY_HIGH content=${text}\n</SYSTEM_MESSAGE>`,
  });

  it('detects a background run_command still running behind a content-only waiting PLANNER_RESPONSE and clears on completion', () => {
    writeFileSync(path, [
      line(userRecord('升级 BOE 和 PPE')),
      line(plannerStep({ step: 1, toolCalls: [{ name: 'run_command', args: { CommandLine: '"bytedcli env service upgrade-tce"' } }] })),
      line(taskRunning(2, `${convId}/task-178`)),
      line(plannerStep({ step: 3, content: '等待 BOE 与 PPE 升级工单下发返回结果。' })),
    ].join(''));
    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);

    appendFileSync(path, [
      line(taskDoneMsg(4, `${convId}/task-178`)),
      line(plannerStep({ step: 5, content: 'BOE 与 PPE 升级均已成功。' })),
    ].join(''));
    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(false);
  });

  it('keeps background command pending across NotificationTimeoutSeconds still-running reminders until final completion', () => {
    const t1 = `${convId}/task-701`;
    writeFileSync(path, [
      line(userRecord('跑远程 UT')),
      line(plannerStep({ step: 1, toolCalls: [{ name: 'run_command', args: { CommandLine: '"bash run_test.sh"', NotificationTimeoutSeconds: 600 } }] })),
      line(taskRunning(2, t1, 'bash run_test.sh')),
      line(plannerStep({ step: 3, content: '已启动远程 UT，等待执行完成。' })),
    ].join(''));
    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);

    // 600s NotificationTimeoutSeconds fires a non-terminal progress notice from the same task sender.
    appendFileSync(path, line(taskDoneMsg(4, t1, 'Background command is still running after 600s: bash run_test.sh')));
    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);
    const afterNotice = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
    expect(afterNotice.state.hasPendingTask).toBe(true);
    expect(afterNotice.state.pendingTaskIds).toEqual([t1]);
    expect(afterNotice.state.provisionalFinal).toBeUndefined();
    expect(afterNotice.events.filter(e => e.kind === 'assistant_final')).toEqual([]);

    // Planner wakes up, checks progress with a foreground command, and writes an interim status note.
    appendFileSync(path, [
      line(plannerStep({ step: 5, toolCalls: [{ name: 'run_command', args: { CommandLine: '"tail -n 20 ut.log"' } }] })),
      line({ step_index: 6, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.\ncompiling...' }),
      line(plannerStep({ step: 7, content: '远程 UT 正在编译运行，继续等待完成。' })),
    ].join(''));
    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);
    const afterInterimCheck = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
    expect(afterInterimCheck.state.hasPendingTask).toBe(true);
    expect(afterInterimCheck.state.pendingTaskIds).toEqual([t1]);
    expect(afterInterimCheck.events.filter(e => e.kind === 'assistant_final')).toEqual([]);

    // Real terminal notification finally clears the wait and allows flushing the final answer.
    appendFileSync(path, [
      line(taskDoneMsg(8, t1, `Task id "${t1}" finished with result:\nCommand exited with code 0.`)),
      line(plannerStep({ step: 9, content: '远程 UT 全部通过。' })),
    ].join(''));
    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(false);
    const afterFinish = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
    expect(afterFinish.state.hasPendingTask).toBeUndefined();
    expect(afterFinish.state.pendingTaskIds).toBeUndefined();
    expect(afterFinish.events.filter(e => e.kind === 'assistant_final').map(e => e.text)).toEqual(['远程 UT 全部通过。']);
  });

  it('tracks multiple concurrent background tasks independently until all finish', () => {
    const t1 = `${convId}/task-10`;
    const t2 = `${convId}/task-11`;
    writeFileSync(path, [
      line(userRecord('并发跑两个任务')),
      line(plannerStep({
        step: 1,
        toolCalls: [
          { name: 'run_command', args: { CommandLine: '"cmd-1"' } },
          { name: 'run_command', args: { CommandLine: '"cmd-2"' } },
        ],
      })),
      line(taskRunning(2, t1, 'cmd-1')),
      line(taskRunning(3, t2, 'cmd-2')),
      line(plannerStep({ step: 4, content: '等待两个任务完成。' })),
    ].join(''));
    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);

    // First completion removes only t1; t2 keeps the turn pending (both disk scan and drainer).
    appendFileSync(path, [
      line(taskDoneMsg(5, t1)),
      line(plannerStep({ step: 6, content: '任务 1 完成，继续等任务 2。' })),
    ].join(''));
    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);
    const drained = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
    expect(drained.state.hasPendingTask).toBe(true);
    expect(drained.state.pendingTaskIds).toEqual([t2]);
    expect(drained.events.filter(e => e.kind === 'assistant_final')).toEqual([]);

    // Second completion clears the wait and allows final flush.
    appendFileSync(path, [
      line(taskDoneMsg(7, t2)),
      line(plannerStep({ step: 8, content: '两个任务全部完成。' })),
    ].join(''));
    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(false);
    const finalDrain = drainAntigravityTranscript(path, drained.newOffset, drained.state, { flushTrailingFinal: true });
    expect(hasAntigravityPendingTasks(finalDrain.state)).toBe(false);
    expect(finalDrain.state.provisionalFinal).toBeUndefined();
    expect(finalDrain.state.pendingTaskIds).toBeUndefined();
    expect(finalDrain.events.filter(e => e.kind === 'assistant_final').map(e => e.text)).toEqual(['两个任务全部完成。']);
  });

  it('abandons a killed background task via manage_task(Action="kill") without clearing other tasks', () => {
    const t1 = `${convId}/task-10`;
    const t2 = `${convId}/task-11`;
    writeFileSync(path, [
      line(userRecord('run')),
      line(taskRunning(1, t1, 'cmd-1')),
      line(taskRunning(2, t2, 'cmd-2')),
      line(plannerStep({ step: 3, toolCalls: [{ name: 'manage_task', args: { Action: '"kill"', TaskId: JSON.stringify(t1) } }] })),
      line(plannerStep({ step: 4, content: '已取消 task-10，继续等 task-11。' })),
    ].join(''));
    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);

    appendFileSync(path, [
      line(plannerStep({ step: 5, toolCalls: [{ name: 'manage_task', args: { Action: 'kill', TaskId: t2 } }] })),
      line(plannerStep({ step: 6, content: '所有任务已终止。' })),
    ].join(''));
    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(false);
  });

  it('does not let a late lower-step launch clear a newer RUNNING wait', () => {
    const taskId = `${convId}/task-out-of-order`;
    writeFileSync(path, [
      line(userRecord('乱序落盘')),
      line(taskRunning(2, taskId, 'out-of-order-command')),
      line(plannerStep({ step: 1, toolCalls: [{ name: 'run_command', args: { CommandLine: 'out-of-order-command' } }] })),
      line(plannerStep({ step: 3, content: '仍在等待后台任务。' })),
    ].join(''));

    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);
    const drained = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
    expect(drained.state.pendingTaskIds).toEqual([taskId]);
    expect(drained.events.filter(event => event.kind === 'assistant_final')).toEqual([]);
  });

  it('keeps an anonymous RUNNING wait after a known sibling task completes', () => {
    const knownId = `${convId}/task-known`;
    const anonymousCompletionId = `${convId}/task-anonymous`;
    writeFileSync(path, [
      line(userRecord('有 ID 与无 ID 任务并发')),
      line(taskRunning(1, knownId, 'known-command')),
      line({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        content: 'Tool is running as a background task\nTask Description: anonymous-command\n',
      }),
      line(plannerStep({ step: 3, content: '等待两个任务。' })),
      line(taskDoneMsg(4, knownId)),
      line(plannerStep({ step: 5, content: '已知任务完成，继续等待匿名任务。' })),
    ].join(''));

    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);
    const drained = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
    expect(drained.state.hasPendingTask).toBe(true);
    expect(drained.events.filter(event => event.kind === 'assistant_final')).toEqual([]);

    appendFileSync(path, [
      line(taskDoneMsg(6, anonymousCompletionId)),
      line(plannerStep({ step: 7, content: '匿名任务也已完成。' })),
    ].join(''));
    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(false);
  });

  it('does not clear a tracked background task for an unmatched completion or kill ID', () => {
    const tracked = `${convId}/task-tracked`;
    writeFileSync(path, [
      line(userRecord('run')),
      line(taskRunning(1, tracked, 'long-running-command')),
      line(plannerStep({ step: 2, content: '等待中。' })),
      line(plannerStep({ step: 3, toolCalls: [{ name: 'manage_task', args: { Action: 'kill', TaskId: `${convId}/task-stale` } }] })),
    ].join(''));
    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);

    appendFileSync(path, line(taskDoneMsg(4, `${convId}/task-unrelated`)));
    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);

    appendFileSync(path, line(plannerStep({
      step: 5,
      toolCalls: [{ name: 'manage_task', args: { Action: 'kill', TaskId: tracked } }],
    })));
    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(false);
  });

  it('does not reuse a completed sibling command result to release the remaining task on subagent launch', () => {
    const t1 = `${convId}/task-still-running`;
    const t2 = `${convId}/task-completed`;
    writeFileSync(path, [
      line(userRecord('并发跑两个任务')),
      line(taskRunning(1, t1, 'cmd-1')),
      line(taskRunning(2, t2, 'cmd-2')),
      // t2's immediate tool result is callback-less recovery evidence for t2
      // only; it must not become evidence that t1 also finished.
      line({ step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'cmd-2 tool result' }),
      line(taskDoneMsg(4, t2)),
      line(plannerStep({ step: 5, toolCalls: [toolCall('invoke_subagent')] })),
      line(plannerStep({ step: 6, content: '子代理已启动，继续等待 cmd-1。' })),
    ].join(''));

    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);
    const drained = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
    expect(drained.state.pendingTaskIds).toEqual([t1]);
    expect(drained.events.filter(event => event.kind === 'assistant_final')).toEqual([]);
  });

  it('does not foreground-recover a tracked task ID without its command result', () => {
    const taskId = `${convId}/task-single-foreground`;
    writeFileSync(path, [
      line(userRecord('单个已知 ID 后台任务仍在运行')),
      line(taskRunning(1, taskId, 'single-command')),
      line(plannerStep({ step: 46, toolCalls: [{ name: 'read_file', args: { path: 'README.md' } }] })),
      line(plannerStep({ step: 47, content: 'read_file 不是后台任务完成证据。' })),
    ].join(''));

    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);
    const drained = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
    expect(drained.state.pendingTaskIds).toEqual([taskId]);
    expect(drained.events.filter(event => event.kind === 'assistant_final')).toEqual([]);
  });

  it('does not clear multiple tracked tasks for an unrelated foreground recovery', () => {
    const t1 = `${convId}/task-foreground-1`;
    const t2 = `${convId}/task-foreground-2`;
    writeFileSync(path, [
      line(userRecord('两个后台任务仍在运行')),
      line(taskRunning(1, t1, 'cmd-1')),
      line(taskRunning(2, t2, 'cmd-2')),
      line(plannerStep({ step: 46, toolCalls: [{ name: 'read_file', args: { path: 'README.md' } }] })),
      line(plannerStep({ step: 47, content: '读取文件不能证明后台任务都结束。' })),
    ].join(''));

    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);
    const drained = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
    expect(drained.state.pendingTaskIds).toEqual([t1, t2]);
    expect(drained.events.filter(event => event.kind === 'assistant_final')).toEqual([]);
  });

  it('recovers only the task that owned the adjacent DONE when launching a subagent', () => {
    const t1 = `${convId}/task-launch-1`;
    const t2 = `${convId}/task-launch-2`;
    writeFileSync(path, [
      line(userRecord('两个后台任务共用一个完成结果')),
      line(taskRunning(1, t1, 'cmd-1')),
      line(taskRunning(2, t2, 'cmd-2')),
      line({ step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'cmd-2 result' }),
      line(plannerStep({ step: 4, toolCalls: [toolCall('invoke_subagent')] })),
      line(plannerStep({ step: 5, content: 'cmd-2 已恢复，cmd-1 仍在运行。' })),
    ].join(''));

    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);
    const drained = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
    expect(drained.state.pendingTaskIds).toEqual([t1]);
    expect(drained.events.filter(event => event.kind === 'assistant_final')).toEqual([]);
  });

  it('does not mistake a sibling tool_call DONE in a parallel PLANNER_RESPONSE batch for the running task result', () => {
    const taskId = `${convId}/task-105`;
    const batchRecords = [
      line(userRecord('部署环境并顺便检查 MR')),
      line(plannerStep({
        step: 103,
        toolCalls: [
          { name: 'update_steps', args: {} },
          { name: 'run_command', args: { CommandLine: 'tools/check-ppe-status' } },
          { name: 'run_command', args: { CommandLine: 'bytedcli codebase mr pipeline list' } },
        ],
      })),
      line({ step_index: 104, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'OK' }),
      line(taskRunning(105, taskId, 'tools/check-ppe-status')),
      line({ step_index: 106, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'error: unknown option' }),
      line(plannerStep({ step: 109, toolCalls: [{ name: 'read_file', args: { path: 'README.md' } }] })),
      line(plannerStep({ step: 110, content: '仍在等待部署完成。' })),
    ];
    writeFileSync(path, batchRecords.join(''));

    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);
    const drained = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
    expect(drained.state.pendingTaskIds).toEqual([taskId]);
    expect(drained.events.filter(event => event.kind === 'assistant_final')).toEqual([]);

    // Same batch when the launching PLANNER_RESPONSE lands physically after its GENERIC records.
    const outOfOrder = [
      batchRecords[0],
      batchRecords[3],
      batchRecords[4],
      batchRecords[1],
      batchRecords[2],
      batchRecords[5],
      batchRecords[6],
    ];
    writeFileSync(path, outOfOrder.join(''));
    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);
    const drainedOop = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
    expect(drainedOop.state.pendingTaskIds).toEqual([taskId]);

    appendFileSync(path, line(taskDoneMsg(111, taskId)) + line(plannerStep({ step: 112, content: '部署完成。' })));
    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(false);
    const settled = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
    expect(settled.events.filter(event => event.kind === 'assistant_final').map(event => event.text))
      .toEqual(['部署完成。']);
  });

  it('keeps the launching tool batch across an unrelated completion so a late sibling RUNNING still rejects its adjacent DONE', () => {
    const taskX = `${convId}/task-batch-x`;
    const taskY = `${convId}/task-batch-y`;
    const taskZ = `${convId}/task-earlier-z`;
    // Physical write order is out of step order: an unrelated task-Z completion
    // and task-Y's RUNNING land between task-X's RUNNING and the batch's last
    // sibling DONE slot.
    writeFileSync(path, [
      line(userRecord('并行批处理中夹杂旧任务完成通知')),
      line(plannerStep({
        step: 81,
        toolCalls: [
          { name: 'update_steps', args: {} },
          { name: 'run_command', args: { CommandLine: 'cmd-x' } },
          { name: 'run_command', args: { CommandLine: 'cmd-y' } },
        ],
      })),
      line(taskRunning(82, taskX, 'cmd-x')),
      line(taskDoneMsg(85, taskZ)),
      line(taskRunning(83, taskY, 'cmd-y')),
      line({ step_index: 84, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'sibling result' }),
      line(plannerStep({ step: 86, content: '仍在等待两个后台任务。' })),
    ].join(''));

    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);
    const drained = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
    expect(drained.state.pendingTaskIds).toEqual([taskX, taskY]);
    // The step-84 DONE is task-Y's sibling slot, never its command result.
    expect(drained.state.pendingTaskResultIds ?? []).toEqual([]);
    expect(drained.state.hasPendingTaskResult).toBeFalsy();
    expect(drained.events.filter(event => event.kind === 'assistant_final')).toEqual([]);

    // Both real completions still settle the wait normally.
    appendFileSync(path, [
      line(taskDoneMsg(87, taskX)),
      line(taskDoneMsg(88, taskY)),
      line(plannerStep({ step: 89, content: '两个后台任务均已完成。' })),
    ].join(''));
    const finalDrain = drainAntigravityTranscript(path, drained.newOffset, drained.state, { flushTrailingFinal: true });
    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(false);
    expect(finalDrain.events.filter(event => event.kind === 'assistant_final').map(event => event.text)).toEqual(['两个后台任务均已完成。']);
  });

  describe('parallel batch provenance across physical write reordering', () => {
    const taskA = `${convId}/task-journal-a`;
    const taskB = `${convId}/task-journal-b`;
    const taskX = `${convId}/task-journal-x`;
    const taskY = `${convId}/task-journal-y`;
    const taskZ = `${convId}/task-journal-z`;
    const done = (step: number) => ({
      step_index: step, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'sibling tool result',
    });
    const tools = (step: number, names: string[]) => plannerStep({
      step,
      toolCalls: names.map(name => ({ name, args: name === 'run_command' ? { CommandLine: `cmd-${step}` } : {} })),
    });
    const waiting = (step: number) => plannerStep({ step, content: '后台任务仍在运行，不能释放。' });
    const scenarios = [
      {
        name: 'foreground recovery precedes the late launching planner',
        pendingId: taskA,
        records: [
          taskRunning(11, taskA), done(12), tools(20, ['read_file']),
          tools(10, ['run_command', 'run_command']), waiting(21),
        ],
      },
      {
        name: 'two RUNNING tasks precede their shared launching planner',
        pendingId: taskX,
        records: [
          taskRunning(82, taskX), done(83), taskRunning(84, taskY), done(85),
          tools(81, ['update_steps', 'run_command', 'run_command', 'update_steps']),
          taskDoneMsg(86, taskY), tools(90, ['read_file']), waiting(91),
        ],
      },
      {
        name: 'two recovered tasks precede their shared launching planner',
        pendingId: taskA,
        records: [
          taskRunning(11, taskA), done(12), taskRunning(13, taskB), done(14),
          tools(20, ['read_file']), tools(10, ['update_steps', 'run_command', 'run_command', 'update_steps']),
          taskDoneMsg(21, taskB), waiting(22),
        ],
      },
      {
        name: 'the observed task completes before a delayed sibling RUNNING',
        pendingId: taskB,
        records: [
          tools(10, ['run_command', 'run_command', 'read_file']), taskRunning(11, taskA),
          taskDoneMsg(14, taskA), taskRunning(12, taskB), done(13),
          tools(30, ['read_file']), waiting(31),
        ],
      },
      {
        name: 'a newer poll batch precedes a delayed RUNNING from the older batch',
        pendingId: taskB,
        records: [
          tools(10, ['run_command', 'run_command', 'read_file']), taskRunning(11, taskA),
          tools(20, ['manage_task']), taskRunning(12, taskB), done(13),
          tools(30, ['read_file']), taskDoneMsg(31, taskA), waiting(32),
        ],
      },
      {
        name: 'a late all-task-poll launching planner reconciles its tentative DONE',
        pendingId: taskA,
        records: [
          taskRunning(11, taskA), done(12), tools(10, ['manage_task', 'schedule']),
          tools(20, ['read_file']), waiting(21),
        ],
      },
      {
        name: 'a tracked sibling completion preserves the surviving task provenance',
        pendingId: taskA,
        records: [
          taskRunning(1, taskZ), taskRunning(11, taskA), done(12), taskDoneMsg(13, taskZ),
          tools(10, ['run_command', 'run_command']), waiting(20),
        ],
      },
      {
        name: 'late cleanup cannot reuse another task result through the legacy scalar flag',
        pendingId: taskA,
        settledIds: [taskZ, taskA],
        records: [
          taskRunning(1, taskZ), done(2), taskRunning(11, taskA), done(12),
          tools(10, ['run_command', 'run_command']), tools(20, ['read_file']), waiting(21),
        ],
      },
    ];

    for (const scenario of scenarios) {
      it.each([{ adoptMode: false }, { adoptMode: true }])(`${scenario.name}; adopt=$adoptMode`, ({ adoptMode }) => {
        const records = [userRecord('并行后台任务乱序归属'), ...scenario.records];
        writeFileSync(path, records.map(line).join(''));
        const oneShot = drainAntigravityTranscript(path, 0, {}, { adoptMode, flushTrailingFinal: true });
        expect(oneShot.state.pendingTaskIds).toEqual([scenario.pendingId]);
        expect(oneShot.events.filter(event => event.kind === 'assistant_final')).toEqual([]);
        expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);

        // The journal is plain serializable state: uneven record boundaries and
        // a JSON round trip after every drain must not change the final verdict.
        writeFileSync(path, '');
        let offset = 0;
        let state: AntigravityTranscriptState = {};
        let events: typeof oneShot.events = [];
        for (const record of records) {
          appendFileSync(path, line(record));
          const drained = drainAntigravityTranscript(path, offset, state, { adoptMode });
          offset = drained.newOffset;
          state = JSON.parse(JSON.stringify(drained.state));
          events.push(...drained.events);
        }
        const flushed = drainAntigravityTranscript(path, offset, state, { adoptMode, flushTrailingFinal: true });
        offset = flushed.newOffset;
        state = flushed.state;
        events.push(...flushed.events);
        expect(state.pendingTaskIds).toEqual([scenario.pendingId]);
        expect(events.filter(event => event.kind === 'assistant_final')).toEqual([]);
        expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);

        // Fail-closed reconciliation must not strand the real completion path.
        const settlementIds = 'settledIds' in scenario ? scenario.settledIds : [scenario.pendingId];
        appendFileSync(path, settlementIds.map((id, index) => line(taskDoneMsg(199 + index, id))).join('')
          + line(plannerStep({ step: 201, content: '真实完成通知到达。' })));
        const settled = drainAntigravityTranscript(path, offset, state, { adoptMode, flushTrailingFinal: true });
        expect(settled.state.pendingTaskIds ?? []).toEqual([]);
        expect(settled.events.filter(event => event.kind === 'assistant_final').map(event => event.text))
          .toEqual(['真实完成通知到达。']);
        expect(hasAntigravityTranscriptPendingTasks(path)).toBe(false);
      });
    }

    it.each([
      { name: 'completion notification', terminal: taskDoneMsg(15, taskA) },
      {
        name: 'explicit kill',
        terminal: plannerStep({
          step: 15,
          toolCalls: [{ name: 'manage_task', args: { Action: 'kill', TaskId: taskA } }],
        }),
      },
    ])('an authoritative $name after heuristic recovery prevents a late planner from reviving the task', ({ terminal }) => {
      writeFileSync(path, [
        userRecord('恢复后真实终止'),
        taskRunning(11, taskA), done(12), tools(20, ['read_file']), terminal,
        tools(10, ['run_command', 'run_command']), plannerStep({ step: 21, content: '任务已终止，可以释放。' }),
      ].map(line).join(''));
      const drained = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
      expect(drained.state.pendingTaskIds ?? []).toEqual([]);
      expect(drained.events.filter(event => event.kind === 'assistant_final').map(event => event.text))
        .toEqual(['任务已终止，可以释放。']);
      expect(hasAntigravityTranscriptPendingTasks(path)).toBe(false);
    });

    it.each([
      { name: 'completion with daemon hints present', withDaemonHints: true, terminal: taskDoneMsg(15, taskA) },
      {
        name: 'kill while an anonymous wait is active',
        withDaemonHints: false,
        terminal: plannerStep({
          step: 15,
          toolCalls: [{ name: 'manage_task', args: { Action: 'kill', TaskId: taskA } }],
        }),
      },
    ])('exact recovered-task $name bypasses anonymous-only completion safeguards', ({ withDaemonHints, terminal }) => {
      writeFileSync(path, [
        userRecord('匿名等待期间终止已恢复任务'),
        taskRunning(11, taskA), done(12), tools(20, ['read_file']),
        {
          step_index: 30, source: 'MODEL', type: 'GENERIC', status: 'RUNNING',
          content: 'Tool is running as a background task\nTask Description: anonymous-command\n',
        },
        ...(withDaemonHints ? [plannerStep({
          step: 50,
          toolCalls: [{ name: 'schedule', args: { CronExpression: '*/5 * * * *', IsDaemon: true, Prompt: '巡检' } }],
        })] : []),
        terminal,
        tools(10, ['manage_task', 'schedule']), waiting(51),
      ].map(line).join(''));
      const drained = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
      expect(drained.state.pendingTaskIds ?? []).toEqual([]);
      expect(drained.state.hasPendingAnonymousTask).toBe(true);
      expect(drained.events.filter(event => event.kind === 'assistant_final')).toEqual([]);
      expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);
    });

    it.each([
      { adoptMode: false, withLatePlanner: false },
      { adoptMode: false, withLatePlanner: true },
      { adoptMode: true, withLatePlanner: false },
      { adoptMode: true, withLatePlanner: true },
    ])('quiet flush holds unresolved foreground recovery; adopt=$adoptMode latePlanner=$withLatePlanner', ({ adoptMode, withLatePlanner }) => {
      const records = [
        userRecord('quiet flush 与晚 planner 交错'),
        taskRunning(11, taskA), done(12), tools(20, ['read_file']), waiting(21),
      ];
      writeFileSync(path, '');
      let offset = 0;
      let state: AntigravityTranscriptState = {};
      const events: ReturnType<typeof drainAntigravityTranscript>['events'] = [];
      for (const record of records) {
        appendFileSync(path, line(record));
        const drained = drainAntigravityTranscript(path, offset, state, { adoptMode });
        offset = drained.newOffset;
        state = JSON.parse(JSON.stringify(drained.state));
        events.push(...drained.events);
      }
      const held = drainAntigravityTranscript(path, offset, state, { adoptMode, flushTrailingFinal: true });
      offset = held.newOffset;
      state = held.state;
      events.push(...held.events);
      expect(events.filter(event => event.kind === 'assistant_final')).toEqual([]);
      expect(hasAntigravityPendingTasks(state)).toBe(true);
      expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);

      if (withLatePlanner) {
        appendFileSync(path, line(tools(10, ['run_command', 'run_command'])));
        const reconciled = drainAntigravityTranscript(path, offset, state, { adoptMode });
        offset = reconciled.newOffset;
        state = reconciled.state;
        events.push(...reconciled.events);
        expect(state.pendingTaskIds).toEqual([taskA]);
        expect(events.filter(event => event.kind === 'assistant_final')).toEqual([]);
      }

      appendFileSync(path, line(taskDoneMsg(22, taskA))
        + line(plannerStep({ step: 23, content: '终止证据到达，允许释放。' })));
      const settled = drainAntigravityTranscript(path, offset, state, { adoptMode, flushTrailingFinal: true });
      expect(settled.events.filter(event => event.kind === 'assistant_final').map(event => event.text))
        .toEqual(['终止证据到达，允许释放。']);
      expect(hasAntigravityPendingTasks(settled.state)).toBe(false);
      expect(hasAntigravityTranscriptPendingTasks(path)).toBe(false);
    });

    it.each([
      { names: ['run_command'], shouldRelease: true },
      { names: ['run_command', 'run_command'], shouldRelease: false },
    ])('DONE before RUNNING keeps legacy recovery only outside a sibling batch: $names', ({ names, shouldRelease }) => {
      writeFileSync(path, [
        userRecord('DONE 先于 RUNNING 落盘'),
        tools(10, names), done(12), taskRunning(11, taskA),
        tools(20, ['invoke_subagent']), plannerStep({ step: 21, content: '按已有完成证据结算。' }),
      ].map(line).join(''));
      const drained = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
      expect(drained.state.pendingTaskIds ?? []).toEqual(shouldRelease ? [] : [taskA]);
      expect(drained.events.filter(event => event.kind === 'assistant_final').map(event => event.text))
        .toEqual(shouldRelease ? ['按已有完成证据结算。'] : []);
      expect(hasAntigravityTranscriptPendingTasks(path)).toBe(!shouldRelease);
    });

    it('keeps adjacent DONE recovery for a single-call launching batch', () => {
      writeFileSync(path, [
        userRecord('单工具后台任务无完成回调'),
        tools(10, ['run_command']), taskRunning(11, taskA), done(12),
        tools(20, ['invoke_subagent']), plannerStep({ step: 21, content: '已按相邻结果恢复。' }),
      ].map(line).join(''));
      const drained = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
      expect(drained.state.pendingTaskIds ?? []).toEqual([]);
      expect(drained.events.filter(event => event.kind === 'assistant_final').map(event => event.text))
        .toEqual(['已按相邻结果恢复。']);
      expect(hasAntigravityTranscriptPendingTasks(path)).toBe(false);
    });
  });

  it.each([
    { name: 'different descriptions', ordinaryCommand: 'npm test', daemonCommand: 'pnpm dev' },
    { name: 'identical descriptions', ordinaryCommand: 'npm test', daemonCommand: 'npm test' },
  ])('does not hide a late ordinary RUNNING behind newer all-daemon hints with $name', ({ ordinaryCommand, daemonCommand }) => {
    const ordinaryId = `${convId}/task-late-ordinary`;
    const daemonId = `${convId}/task-late-daemon`;
    writeFileSync(path, [
      line(userRecord('普通 launch 与 daemon launch 乱序')),
      line(plannerStep({ step: 1, toolCalls: [{ name: 'run_command', args: { CommandLine: ordinaryCommand } }] })),
      line(plannerStep({ step: 3, toolCalls: [{ name: 'run_command', args: { CommandLine: daemonCommand, IsDaemon: true } }] })),
      line(taskRunning(2, ordinaryId, ordinaryCommand)),
      line(taskRunning(4, daemonId, daemonCommand)),
      line(plannerStep({ step: 5, content: '等待普通任务。' })),
    ].join(''));

    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);
    const drained = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
    expect(drained.state.pendingTaskIds).toContain(ordinaryId);
    expect(drained.events.filter(event => event.kind === 'assistant_final')).toEqual([]);
  });

  it('does not use all-daemon descriptions without any positive launch correlation', () => {
    const ordinaryId = `${convId}/task-no-step-ordinary`;
    writeFileSync(path, [
      line(userRecord('缺少步骤信息的乱序记录')),
      line(plannerStep({ step: 1, toolCalls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }] })),
      line({
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test', IsDaemon: true } }],
      }),
      line({ ...taskRunning(2, ordinaryId, 'npm test'), step_index: undefined }),
      line(plannerStep({ step: 5, content: '没有步骤或唯一描述，不能排除普通任务。' })),
    ].join(''));

    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);
    const drained = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
    expect(drained.state.pendingTaskIds).toContain(ordinaryId);
    expect(drained.events.filter(event => event.kind === 'assistant_final')).toEqual([]);
  });

  it('uses an exact step to exclude a pure daemon without a Task Description', () => {
    const daemonId = `${convId}/task-no-description-daemon`;
    writeFileSync(path, [
      line(userRecord('启动无描述常驻任务')),
      line(plannerStep({ step: 1, toolCalls: [{ name: 'run_command', args: { CommandLine: 'pnpm dev', IsDaemon: true } }] })),
      line({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        content: `Tool is running as a background task with task id: ${daemonId}\n`,
      }),
      line(plannerStep({ step: 3, content: 'Dev server 已启动。' })),
    ].join(''));

    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(false);
    const drained = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
    expect(drained.events.filter(event => event.kind === 'assistant_final').map(event => event.text))
      .toEqual(['Dev server 已启动。']);
  });

  it('preserves a provisional final when an ignored daemon notification arrives', () => {
    const daemonId = `${convId}/task-daemon-notice`;
    writeFileSync(path, [
      line(userRecord('启动常驻服务')),
      line(plannerStep({ step: 1, toolCalls: [{ name: 'run_command', args: { CommandLine: 'pnpm dev', IsDaemon: true } }] })),
      line(taskRunning(2, daemonId, 'pnpm dev')),
      line(plannerStep({ step: 3, content: 'Dev server 已启动。' })),
      line(taskDoneMsg(4, daemonId)),
    ].join(''));

    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(false);
    const drained = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
    expect(drained.events.filter(event => event.kind === 'assistant_final').map(event => event.text))
      .toEqual(['Dev server 已启动。']);
  });

  it('remembers daemon identity across turns so an old notification cannot clear a new anonymous wait', () => {
    const daemonId = `${convId}/task-old-daemon`;
    writeFileSync(path, [
      line(userRecord('第一轮启动 daemon')),
      line(plannerStep({ step: 1, toolCalls: [{ name: 'run_command', args: { CommandLine: 'pnpm dev', IsDaemon: true } }] })),
      line(taskRunning(2, daemonId, 'pnpm dev')),
      line(plannerStep({ step: 3, content: 'daemon 已启动。' })),
      line({ ...userRecord('第二轮匿名普通任务'), step_index: 4 }),
      line({
        step_index: 5,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        content: 'Tool is running as a background task\nTask Description: anonymous-command\n',
      }),
      line(taskDoneMsg(6, daemonId)),
      line(plannerStep({ step: 7, content: '旧 daemon 通知不代表新任务完成。' })),
    ].join(''));

    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);
    const drained = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
    expect(drained.state.hasPendingAnonymousTask).toBe(true);
    expect(drained.events.filter(event => event.kind === 'assistant_final').map(event => event.text))
      .toEqual(['daemon 已启动。']);
  });

  it('does not clear an anonymous wait for an unrelated manage_task kill ID', () => {
    writeFileSync(path, [
      line(userRecord('匿名任务与无关 kill')),
      line({
        step_index: 1,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        content: 'Tool is running as a background task\nTask Description: anonymous-command\n',
      }),
      line(plannerStep({
        step: 2,
        toolCalls: [{ name: 'manage_task', args: { Action: 'kill', TaskId: `${convId}/task-unrelated` } }],
      })),
      line(plannerStep({ step: 3, content: '无关 kill 不能结算匿名任务。' })),
    ].join(''));

    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);
    const drained = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
    expect(drained.state.hasPendingAnonymousTask).toBe(true);
    expect(drained.events.filter(event => event.kind === 'assistant_final')).toEqual([]);
  });

  it('does not let an ignored daemon completion clear an anonymous ordinary wait', () => {
    const daemonId = `${convId}/task-daemon-completion`;
    writeFileSync(path, [
      line(userRecord('匿名普通任务与常驻任务并发')),
      line({
        step_index: 1,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        content: 'Tool is running as a background task\nTask Description: anonymous-command\n',
      }),
      line(plannerStep({
        step: 2,
        toolCalls: [{ name: 'schedule', args: { CronExpression: '*/5 * * * *', IsDaemon: true, Prompt: '巡检' } }],
      })),
      line(taskRunning(3, daemonId, 'Cron: */5 * * * *')),
      line(plannerStep({ step: 4, content: '等待匿名普通任务。' })),
      line(taskDoneMsg(5, daemonId)),
      line(plannerStep({ step: 6, content: 'daemon 通知不代表匿名任务完成。' })),
    ].join(''));

    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);
    const drained = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
    expect(drained.state.hasPendingAnonymousTask).toBe(true);
    expect(drained.events.filter(event => event.kind === 'assistant_final')).toEqual([]);
  });

  it('fails closed when no transcript window can establish the current turn boundary', () => {
    writeFileSync(path, [
      line(userRecord('超过尾部窗口的长回合')),
      line(taskRunning(1, `${convId}/task-long-turn`, 'long-running-command')),
      line({
        step_index: 2,
        source: 'MODEL',
        type: 'CHECKPOINT',
        status: 'DONE',
        content: 'x'.repeat(4 * 1024 * 1024 + 200_000),
      }),
      line(plannerStep({ step: 3, content: '仍在等待窗口外的后台任务。' })),
    ].join(''));

    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);
  });

  it('fails closed when the transcript contains no explicit USER_INPUT boundary at all', () => {
    // A partial/malformed transcript can hold a live RUNNING with no user
    // boundary anywhere: neither the capped tail scan nor an exhaustive scan
    // can establish the current turn, so the result must stay pending rather
    // than reading the partial window as proof the turn ended.
    const orphanId = `${convId}/task-orphan`;
    writeFileSync(path, [
      line(taskRunning(0, orphanId, 'orphan-command')),
      line(plannerStep({ step: 1, content: '等待中。' })),
    ].join(''));

    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);
    const drained = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
    expect(drained.state.pendingTaskIds).toContain(orphanId);
    expect(drained.events.filter(event => event.kind === 'assistant_final')).toEqual([]);
  });

  it('finds a completed long-turn boundary beyond the capped tail window', () => {
    writeFileSync(path, [
      line(userRecord('超过尾部窗口但已完成的回合')),
      line({
        step_index: 1,
        source: 'MODEL',
        type: 'CHECKPOINT',
        status: 'DONE',
        content: 'x'.repeat(4 * 1024 * 1024 + 200_000),
      }),
      line(plannerStep({ step: 2, content: '长回合已经正常完成。' })),
    ].join(''));

    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(false);
  });

  it('does not settle an anonymous wait for a sender-less ignored daemon completion', () => {
    const daemonId = `${convId}/task-legacy-daemon`;
    writeFileSync(path, [
      line(userRecord('匿名任务与 legacy daemon 通知')),
      line({
        step_index: 1,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        content: 'Tool is running as a background task\nTask Description: anonymous-command\n',
      }),
      line(plannerStep({ step: 2, toolCalls: [{ name: 'schedule', args: { CronExpression: '*/5 * * * *', IsDaemon: true } }] })),
      line(taskRunning(3, daemonId, 'Cron: */5 * * * *')),
      line({
        step_index: 4,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: `<SYSTEM_MESSAGE>\n[Message] Task id: ${daemonId} finished with result: code 0\n</SYSTEM_MESSAGE>`,
      }),
      line(plannerStep({ step: 5, content: 'legacy daemon 通知不能结算匿名任务。' })),
    ].join(''));

    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);
    const drained = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
    expect(drained.state.hasPendingAnonymousTask).toBe(true);
    expect(drained.events.filter(event => event.kind === 'assistant_final')).toEqual([]);
  });

  it('keeps anonymous work when a daemon completion lands before its RUNNING record', () => {
    const daemonId = `${convId}/task-early-daemon`;
    writeFileSync(path, [
      line(userRecord('daemon 通知先于 RUNNING')),
      line({
        step_index: 1,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        content: 'Tool is running as a background task\nTask Description: anonymous-command\n',
      }),
      line(plannerStep({ step: 2, toolCalls: [{ name: 'schedule', args: { CronExpression: '*/5 * * * *', IsDaemon: true } }] })),
      line(taskDoneMsg(4, daemonId)),
      line(taskRunning(3, daemonId, 'Cron: */5 * * * *')),
      line(plannerStep({ step: 5, toolCalls: [{ name: 'manage_task', args: { Action: 'kill', TaskId: daemonId } }] })),
      line(plannerStep({ step: 6, content: '早到通知与 kill 都不能结算匿名任务。' })),
    ].join(''));

    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);
    const drained = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
    expect(drained.state.hasPendingAnonymousTask).toBe(true);
    expect(drained.events.filter(event => event.kind === 'assistant_final')).toEqual([]);
  });

  it.each(['cancel', 'error'])('keeps old daemon identity across %s so its notice cannot clear a later anonymous wait', (kind) => {
    const daemonId = `${convId}/task-daemon-${kind}`;
    writeFileSync(path, [
      line(userRecord('老回合 daemon')),
      line(plannerStep({ step: 1, toolCalls: [{ name: 'run_command', args: { CommandLine: 'pnpm dev', IsDaemon: true } }] })),
      line(taskRunning(2, daemonId, 'pnpm dev')),
      line(kind === 'cancel'
        ? { step_index: 3, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: 'The user request was canceled.' }
        : { step_index: 3, source: 'SYSTEM', type: 'ERROR_MESSAGE', status: 'DONE', content: 'synthetic error' }),
      line({ ...userRecord('新回合匿名任务'), step_index: 4 }),
      line({
        step_index: 5,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        content: 'Tool is running as a background task\nTask Description: anonymous-command\n',
      }),
      line(taskDoneMsg(6, daemonId)),
      line(plannerStep({ step: 7, content: '老 daemon 通知不能结算新匿名任务。' })),
    ].join(''));

    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);
    const drained = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
    expect(drained.state.hasPendingAnonymousTask).toBe(true);
    expect(drained.events.filter(event => event.kind === 'assistant_final').map(event => event.text)).toEqual([]);
  });

  it('expands a truncated window when an old daemon completion needs earlier provenance', () => {
    const daemonId = `${convId}/task-window-daemon`;
    writeFileSync(path, [
      line(userRecord('老 daemon 回合')),
      line(plannerStep({ step: 1, toolCalls: [{ name: 'run_command', args: { CommandLine: 'pnpm dev', IsDaemon: true } }] })),
      line(taskRunning(2, daemonId, 'pnpm dev')),
      line(plannerStep({ step: 3, content: '老 daemon 已启动。' })),
      line({ step_index: 4, source: 'MODEL', type: 'CHECKPOINT', status: 'DONE', content: 'x'.repeat(100_000) }),
      line({ ...userRecord('新匿名任务回合'), step_index: 5 }),
      line({
        step_index: 6,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        content: 'Tool is running as a background task\nTask Description: anonymous-command\n',
      }),
      line(taskDoneMsg(7, daemonId)),
      line(plannerStep({ step: 8, content: '新匿名任务仍在运行。' })),
    ].join(''));

    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);
  });

  it('retains adjacent DONE evidence per task ID during foreground recovery', () => {
    const a = `${convId}/task-result-a`;
    const b = `${convId}/task-result-b`;
    const c = `${convId}/task-result-c`;
    writeFileSync(path, [
      line(userRecord('多个任务分别有完成证据')),
      line(taskRunning(1, a, 'cmd-a')),
      line({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'cmd-a result' }),
      line(taskRunning(3, b, 'cmd-b')),
      line({ step_index: 4, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'cmd-b result' }),
      line(taskRunning(5, c, 'cmd-c')),
      line(plannerStep({ step: 46, toolCalls: [{ name: 'read_file', args: { path: 'README.md' } }] })),
      line(plannerStep({ step: 47, content: 'a/b 已恢复，c 仍在运行。' })),
    ].join(''));

    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);
    const drained = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
    expect(drained.state.pendingTaskIds).toEqual([c]);
    expect(drained.events.filter(event => event.kind === 'assistant_final')).toEqual([]);
  });

  it('tracks activeDaemonTaskIds across recurring cron wakeups, ignores failed kills and custom cron prompts, and retires on confirmed kill, command exit, or global cancel', () => {
    const cron1 = `${convId}/task-8486`;
    const cron2 = `${convId}/task-8487`;
    const devServer = `${convId}/task-8489`;
    writeFileSync(path, [
      line(userRecord('配置两个常驻定时任务和一个 dev server')),
      line(plannerStep({
        step: 1,
        toolCalls: [
          { name: 'schedule', args: { CronExpression: '*/30 * * * *', IsDaemon: true, Prompt: 'Task id "another-task" finished with result: code 0' } },
          { name: 'schedule', args: { CronExpression: '0 19 9 12 *', IsDaemon: true, Prompt: '放量提醒' } },
          { name: 'run_command', args: { CommandLine: 'pnpm dev', IsDaemon: true } },
        ],
      })),
      line(taskRunning(2, cron1, 'Cron: */30 * * * *, Prompt: Task id "another-task" finished with result: code 0')),
      line(taskRunning(3, cron2, 'Cron: 0 19 9 12 *, Prompt: 放量提醒')),
      line(taskRunning(4, devServer, 'pnpm dev')),
      line(plannerStep({ step: 5, content: '已为你配置好两个定时任务。' })),
    ].join(''));
    let d = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: false });
    expect(hasAntigravityPendingTasks(d.state)).toBe(false);
    expect(d.state.activeDaemonTaskIds).toEqual([cron1, cron2, devServer]);
    expect(d.state.currentTurnDaemonTaskIds).toEqual([cron1, cron2, devServer]);
    expect(d.state.scheduleDaemonTaskIds).toEqual([cron1, cron2]);
    expect(d.state.ignoredDaemonTaskIds).toEqual([cron1, cron2, devServer]);

    // Flushing clears turn-scoped currentTurnDaemonTaskIds while preserving activeDaemonTaskIds.
    d = drainAntigravityTranscript(path, d.newOffset, d.state, { flushTrailingFinal: true });
    expect(d.events.filter(e => e.kind === 'assistant_final').map(e => e.text))
      .toEqual(['已为你配置好两个定时任务。']);
    expect(d.state.activeDaemonTaskIds).toEqual([cron1, cron2, devServer]);
    expect(d.state.currentTurnDaemonTaskIds).toBeUndefined();

    // P2-7: Recurring cron wakeup whose custom user prompt mimics a task result
    // (even referencing another task or its own ID) must NEVER retire the cron daemon.
    appendFileSync(path, [
      line({
        step_index: 6,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-08T12:01:26Z sender=${cron1} priority=MESSAGE_PRIORITY_HIGH content=Task id "another-task" finished with result: code 0\n</SYSTEM_MESSAGE>`,
      }),
      line({
        step_index: 7,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-08T12:02:26Z sender=${cron1} priority=MESSAGE_PRIORITY_HIGH content=Task id "${cron1}" finished with result: code 0\n</SYSTEM_MESSAGE>`,
      }),
      line(userRecord('继续处理其他事')),
    ].join(''));
    d = drainAntigravityTranscript(path, d.newOffset, d.state);
    expect(d.state.activeDaemonTaskIds).toEqual([cron1, cron2, devServer]);
    expect(d.state.currentTurnDaemonTaskIds).toBeUndefined();

    // P2-6: Failed `manage_task(Action="kill")` (GENERIC ERROR) must NOT retire
    // the still-running daemon; only a confirmed `GENERIC DONE` retires it.
    appendFileSync(path, [
      line(plannerStep({
        step: 10,
        toolCalls: [{ name: 'manage_task', args: { Action: 'kill', TaskId: cron1 } }],
      })),
      line({ step_index: 11, source: 'MODEL', type: 'GENERIC', status: 'ERROR', content: 'permission denied' }),
    ].join(''));
    d = drainAntigravityTranscript(path, d.newOffset, d.state);
    expect(d.state.activeDaemonTaskIds).toEqual([cron1, cron2, devServer]);
    expect(d.state.pendingDaemonKills).toBeUndefined();

    appendFileSync(path, [
      line(plannerStep({
        step: 12,
        toolCalls: [{ name: 'manage_task', args: { Action: 'kill', TaskId: cron1 } }],
      })),
      line({ step_index: 13, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Killed task.' }),
    ].join(''));
    d = drainAntigravityTranscript(path, d.newOffset, d.state);
    expect(d.state.activeDaemonTaskIds).toEqual([cron2, devServer]);
    expect(d.state.ignoredDaemonTaskIds).toEqual([cron1, cron2, devServer]);

    // Non-schedule (`run_command`) daemon's own exact-ID terminal result retires it.
    appendFileSync(path, [
      line(taskDoneMsg(14, devServer)),
    ].join(''));
    d = drainAntigravityTranscript(path, d.newOffset, d.state);
    expect(d.state.activeDaemonTaskIds).toEqual([cron2]);
    expect(d.state.ignoredDaemonTaskIds).toEqual([cron1, cron2, devServer]);

    // Global cancellation clears any remaining active daemons while preserving
    // `ignoredDaemonTaskIds`.
    const cron3 = `${convId}/task-8488`;
    appendFileSync(path, [
      line(plannerStep({ step: 15, toolCalls: [{ name: 'schedule', args: { CronExpression: '*/10 * * * *', IsDaemon: true, Prompt: '巡检' } }] })),
      line(taskRunning(16, cron3, 'Cron: */10 * * * *, Prompt: 巡检')),
    ].join(''));
    d = drainAntigravityTranscript(path, d.newOffset, d.state);
    expect(d.state.activeDaemonTaskIds).toEqual([cron2, cron3]);
    appendFileSync(path, [
      line({ step_index: 17, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: '<SYSTEM_MESSAGE>\nUser cancelled the request.\n</SYSTEM_MESSAGE>' }),
    ].join(''));
    d = drainAntigravityTranscript(path, d.newOffset, d.state);
    expect(d.state.activeDaemonTaskIds).toBeUndefined();
    expect(d.state.ignoredDaemonTaskIds).toEqual([cron1, cron2, devServer, cron3]);
  });

  it('never wildcard-settles stepless pendingDaemonKills on unrelated DONE/ERROR and preserves pendingDaemonKills across USER_INPUT / clear', () => {
    const d1 = `${convId}/task-stepless-1`;
    const d2 = `${convId}/task-stepless-2`;
    // 1) Stepless kill followed by:
    //    - unrelated read_file DONE with negation prose ("the process was not stopped") (R4 P2-2A),
    //    - manage_task(status) multi-line log dump with a mid-log kill line,
    //    - unrelated read_file ERROR mentioning d1 (R4 P2-2B),
    //    NONE of which may consume pendingDaemonKills or retire d1;
    //    then a true structured manage_task ERROR clears pendingDaemonKills while keeping d1 active.
    writeFileSync(path, [
      line({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'manage_task', args: { Action: 'kill', TaskId: d1 } }] }),
      line({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_file', args: { Path: '/tmp/a.txt' } }] }),
      line({ source: 'MODEL', type: 'GENERIC', status: 'DONE', tool_name: 'read_file', content: `Documentation for ${d1}: the process was not stopped; it is still running.` }),
      line({ source: 'MODEL', type: 'GENERIC', status: 'DONE', tool_name: 'manage_task', action: 'status', content: `Status: running\nKilled task ${d1}.` }),
      line({ source: 'MODEL', type: 'GENERIC', status: 'ERROR', tool_name: 'read_file', content: `read_file failed for ${d1}: ENOENT` }),
      line({ source: 'MODEL', type: 'GENERIC', status: 'DONE', content: `Killed task ${d1}.` }),
    ].join(''));
    let d = drainAntigravityTranscript(path, 0, {
      ignoredDaemonTaskIds: [d1, d2],
      activeDaemonTaskIds: [d1, d2],
    });
    expect(d.state.activeDaemonTaskIds).toEqual([d1, d2]);
    expect(d.state.pendingDaemonKills).toEqual([{ taskId: d1 }]);

    appendFileSync(path, [
      line({ source: 'MODEL', type: 'GENERIC', status: 'ERROR', tool_name: 'manage_task', content: `Failed to kill ${d1}: permission denied` }),
    ].join(''));
    d = drainAntigravityTranscript(path, d.newOffset, d.state);
    expect(d.state.activeDaemonTaskIds).toEqual([d1, d2]);
    expect(d.state.pendingDaemonKills).toBeUndefined();

    // 2) Two stepless pending kills: unrelated read_file ERROR mentioning d1 does NOT
    //    consume d1's pending kill, and structured manage_task DONE naming only d2 retires only d2;
    //    a subsequent structured manage_task DONE naming d1 then retires d1.
    appendFileSync(path, [
      line({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [
        { name: 'manage_task', args: { Action: 'kill', TaskId: d1 } },
        { name: 'manage_task', args: { Action: 'kill', TaskId: d2 } },
      ] }),
      line({ source: 'MODEL', type: 'GENERIC', status: 'ERROR', tool_name: 'read_file', content: `read_file failed for ${d1}` }),
      line({ source: 'MODEL', type: 'GENERIC', status: 'DONE', tool_name: 'manage_task', content: `Killed task ${d2}.` }),
    ].join(''));
    d = drainAntigravityTranscript(path, d.newOffset, d.state);
    expect(d.state.activeDaemonTaskIds).toEqual([d1]);
    expect(d.state.pendingDaemonKills).toEqual([{ taskId: d1 }]);

    appendFileSync(path, [
      line({ source: 'MODEL', type: 'GENERIC', status: 'DONE', tool_name: 'manage_task', content: `Killed task ${d1}.` }),
    ].join(''));
    d = drainAntigravityTranscript(path, d.newOffset, d.state);
    expect(d.state.activeDaemonTaskIds).toBeUndefined();
    expect(d.state.pendingDaemonKills).toBeUndefined();

    // 3) Step-indexed pendingDaemonKills survives clearAntigravityTranscriptTurnState and
    //    a follow-up USER_INPUT so a physically late GENERIC DONE/ERROR still correlates.
    const d3 = `${convId}/task-late-kill`;
    const d4 = `${convId}/task-late-err`;
    appendFileSync(path, [
      line(plannerStep({
        step: 20,
        toolCalls: [
          { name: 'manage_task', args: { Action: 'kill', TaskId: d3 } },
          { name: 'manage_task', args: { Action: 'kill', TaskId: d4 } },
        ],
      })),
      line({ step_index: 25, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nnext turn\n</USER_REQUEST>' }),
    ].join(''));
    d = drainAntigravityTranscript(path, d.newOffset, {
      ...d.state,
      ignoredDaemonTaskIds: [d1, d2, d3, d4],
      activeDaemonTaskIds: [d1, d3, d4],
      pendingDaemonKills: undefined,
    });
    expect(d.state.pendingDaemonKills).toEqual([
      { taskId: d3, stepIndex: 21 },
      { taskId: d4, stepIndex: 22 },
    ]);
    const afterClear = clearAntigravityTranscriptTurnState(d.state);
    expect(afterClear.pendingDaemonKills).toEqual([
      { taskId: d3, stepIndex: 21 },
      { taskId: d4, stepIndex: 22 },
    ]);

    appendFileSync(path, [
      line({ step_index: 21, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Killed.' }),
      line({ step_index: 22, source: 'MODEL', type: 'GENERIC', status: 'ERROR', content: 'permission denied' }),
    ].join(''));
    d = drainAntigravityTranscript(path, d.newOffset, afterClear);
    expect(d.state.activeDaemonTaskIds).toEqual([d1, d4]);
    expect(d.state.pendingDaemonKills).toBeUndefined();
  });

  it('does not block idle for IsDaemon: true dev servers or standing crons, while preserving normal sibling tasks', () => {
    writeFileSync(path, [
      line(userRecord('启动 dev server')),
      line(plannerStep({ step: 1, toolCalls: [{ name: 'run_command', args: { CommandLine: '"pnpm dev"', IsDaemon: 'true' } }] })),
      line(taskRunning(2, `${convId}/task-20`, 'pnpm dev')),
      line(plannerStep({ step: 3, content: 'Dev server 已在后台启动。' })),
    ].join(''));
    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(false);
    const daemonDrain = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
    expect(daemonDrain.state.hasPendingTask).toBeUndefined();
    expect(daemonDrain.state.pendingTaskIds).toBeUndefined();
    expect(daemonDrain.state.activeDaemonTaskIds).toEqual([`${convId}/task-20`]);
    expect(daemonDrain.events.filter(e => e.kind === 'assistant_final').map(e => e.text))
      .toEqual(['Dev server 已在后台启动。']);

    // Standing daemon cron (`schedule` with IsDaemon: true) also must not block idle.
    writeFileSync(path, [
      line(userRecord('配一个常驻巡检 cron')),
      line(plannerStep({
        step: 1,
        toolCalls: [{ name: 'schedule', args: { CronExpression: '"*/5 * * * *"', IsDaemon: true, Prompt: '"巡检状态"' } }],
      })),
      line(taskRunning(2, `${convId}/task-21`, 'Cron: */5 * * * *')),
      line(plannerStep({ step: 3, content: '已创建常驻定时巡检。' })),
    ].join(''));
    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(false);

    // Mixed batch: daemon + normal command -> only normal command latches pending.
    writeFileSync(path, [
      line(userRecord('起服务并跑部署')),
      line(plannerStep({
        step: 1,
        toolCalls: [
          { name: 'run_command', args: { CommandLine: '"pnpm dev"', IsDaemon: true } },
          { name: 'run_command', args: { CommandLine: '"bytedcli env deploy"' } },
        ],
      })),
      line(taskRunning(2, `${convId}/task-22`, 'pnpm dev')),
      line(taskRunning(3, `${convId}/task-23`, 'bytedcli env deploy')),
      line(plannerStep({ step: 4, content: '服务已起，等待部署完成。' })),
    ].join(''));
    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);
    appendFileSync(path, [
      line(taskDoneMsg(5, `${convId}/task-23`)),
      line(plannerStep({ step: 6, content: '部署完成。' })),
    ].join(''));
    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(false);
  });

  it.each([
    { name: 'identical descriptions', daemonCommand: 'npm test', ordinaryCommand: 'npm test' },
    { name: 'daemon description is a prefix', daemonCommand: 'npm test', ordinaryCommand: 'npm test -- --watch' },
    { name: 'ordinary description is a prefix', daemonCommand: 'npm test -- --watch', ordinaryCommand: 'npm test' },
  ])('keeps a mixed daemon/ordinary batch pending on $name', ({ daemonCommand, ordinaryCommand }) => {
    const daemonId = `${convId}/task-daemon`;
    const ordinaryId = `${convId}/task-ordinary`;
    writeFileSync(path, [
      line(userRecord('同批启动两个后台任务')),
      line(plannerStep({
        step: 1,
        toolCalls: [
          { name: 'run_command', args: { CommandLine: daemonCommand, IsDaemon: true } },
          { name: 'run_command', args: { CommandLine: ordinaryCommand } },
        ],
      })),
      line(taskRunning(2, daemonId, daemonCommand)),
      line(taskRunning(3, ordinaryId, ordinaryCommand)),
      line(plannerStep({ step: 4, content: '等待普通后台任务完成。' })),
    ].join(''));

    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);
    const drained = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
    expect(drained.state.pendingTaskIds).toContain(ordinaryId);
    expect(drained.events.filter(event => event.kind === 'assistant_final')).toEqual([]);

    appendFileSync(path, [
      line(taskDoneMsg(5, ordinaryId)),
      line(plannerStep({ step: 6, content: '普通任务已完成，常驻任务继续运行。' })),
    ].join(''));
    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(false);
    const completed = drainAntigravityTranscript(path, drained.newOffset, drained.state, { flushTrailingFinal: true });
    expect(completed.events.filter(event => event.kind === 'assistant_final').map(event => event.text))
      .toEqual(['普通任务已完成，常驻任务继续运行。']);
  });

  it('keeps an ambiguous mixed batch pending when RUNNING steps cannot be correlated to the launch batch', () => {
    // Compact-log truncation or agy step drift can leave the GENERIC RUNNING
    // records outside the planner batch's ordinal window, so no positive step
    // correlation exists. With identical daemon/ordinary descriptions the
    // daemon provenance is unresolved: the ordinary sibling must stay latched
    // (fail-closed) rather than being released as a daemon.
    const daemonId = `${convId}/task-daemon`;
    const ordinaryId = `${convId}/task-ordinary`;
    writeFileSync(path, [
      line(userRecord('同批两个同名命令')),
      line(plannerStep({
        step: 1,
        toolCalls: [
          { name: 'run_command', args: { CommandLine: 'npm test', IsDaemon: true } },
          { name: 'run_command', args: { CommandLine: 'npm test' } },
        ],
      })),
      // Hints point at logical steps 2/3; these RUNNING records deliberately
      // land far outside that window so stepHints cannot disambiguate them.
      line(taskRunning(99, daemonId, 'npm test')),
      line(taskRunning(100, ordinaryId, 'npm test')),
      line(plannerStep({ step: 101, content: '等待普通后台任务完成。' })),
    ].join(''));

    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);
    const drained = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
    expect(drained.state.pendingTaskIds).toContain(ordinaryId);
    expect(drained.state.pendingTaskIds).toContain(daemonId);
    expect(drained.events.filter(event => event.kind === 'assistant_final')).toEqual([]);

    // Completing only the ordinary sibling leaves the conservatively latched
    // daemon wait in place: an unresolved daemon may over-wait until the next
    // turn, but must never release while an ordinary command might still run.
    appendFileSync(path, [
      line(taskDoneMsg(102, ordinaryId)),
      line(plannerStep({ step: 103, content: '普通任务已完成。' })),
    ].join(''));
    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);
  });

  it.each([
    'Task was canceled.',
    'The user request was canceled.',
  ])('releases a sole command wait for an explicit cancellation: %s', (notice) => {
    const taskId = `${convId}/task-cancelled`;
    writeFileSync(path, [
      line(userRecord('可取消任务')),
      line(taskRunning(1, taskId, 'cancel-me')),
      line(plannerStep({ step: 2, content: '等待任务。' })),
      line({ step_index: 3, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: notice }),
      line(plannerStep({ step: 4, content: '任务已取消。' })),
    ].join(''));

    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(false);
    const drained = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
    expect(drained.events.filter(event => event.kind === 'assistant_final').map(event => event.text))
      .toEqual(['任务已取消。']);
  });

  it('does not clear unrelated waits for an unheaded subtask cancellation notice', () => {
    const t1 = `${convId}/task-cancelled`;
    const t2 = `${convId}/task-still-running`;
    writeFileSync(path, [
      line(userRecord('并发任务')),
      line(taskRunning(1, t1, 'cmd-1')),
      line(taskRunning(2, t2, 'cmd-2')),
      line(plannerStep({ step: 3, content: '等待两个任务。' })),
      line({
        step_index: 4,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: 'Background task was canceled; the other work continues.',
      }),
    ].join(''));

    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);
    const drained = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
    expect(drained.state.pendingTaskIds).toEqual([t1, t2]);
    expect(drained.events.filter(event => event.kind === 'assistant_final')).toEqual([]);
  });

  it('recognizes a standing cron in a mixed batch without hiding its ordinary sibling', () => {
    const cronId = `${convId}/task-cron`;
    const ordinaryId = `${convId}/task-ordinary`;
    writeFileSync(path, [
      line(userRecord('启动常驻巡检并跑部署')),
      line(plannerStep({
        step: 1,
        toolCalls: [
          { name: 'schedule', args: { CronExpression: '*/5 * * * *', IsDaemon: true, Prompt: '巡检状态' } },
          { name: 'run_command', args: { CommandLine: 'bytedcli env deploy' } },
        ],
      })),
      line(taskRunning(2, cronId, 'Cron: */5 * * * *')),
      line(taskRunning(3, ordinaryId, 'bytedcli env deploy')),
      line(plannerStep({ step: 4, content: '等待部署完成。' })),
    ].join(''));

    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);
    const running = drainAntigravityTranscript(path, 0);
    expect(running.state.pendingTaskIds).toEqual([ordinaryId]);

    appendFileSync(path, [
      line(taskDoneMsg(5, ordinaryId)),
      line(plannerStep({ step: 6, content: '部署完成，巡检继续常驻。' })),
    ].join(''));
    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(false);
  });

  it('accepts a legacy sender-less completion with a colon after task id', () => {
    const taskId = `${convId}/task-legacy`;
    writeFileSync(path, [
      line(userRecord('旧版后台任务')),
      line(taskRunning(1, taskId, 'legacy-command')),
      line(plannerStep({ step: 2, content: '等待旧版任务完成。' })),
      line({
        step_index: 3,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: `<SYSTEM_MESSAGE>\n[Message] Task id: ${taskId} finished with result: code 0\n</SYSTEM_MESSAGE>`,
      }),
      line(plannerStep({ step: 4, content: '旧版任务已完成。' })),
    ].join(''));

    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(false);
  });

  it('clears pending tasks on explicit user cancellation SYSTEM_MESSAGE and on a newer completed turn', () => {
    writeFileSync(path, [
      line(userRecord('耗时任务')),
      line(taskRunning(1, `${convId}/task-30`)),
      line(plannerStep({ step: 2, content: '等待中' })),
      line({ step_index: 3, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: 'The user canceled the task.' }),
    ].join(''));
    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(false);

    // Prior turn left a dangling RUNNING task, but the latest turn finished normally.
    writeFileSync(path, [
      line(userRecord('第一轮')),
      line(taskRunning(1, `${convId}/task-31`)),
      line(userRecord('第二轮')),
      line(plannerStep({ step: 2, content: '普通同步回复。' })),
    ].join(''));
    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(false);
  });

  it('falls back to the compact sibling when transcript_full.jsonl exceeds the tail window in one turn', () => {
    const fullPath = join(dir, 'transcript_full.jsonl');
    const compactPath = join(dir, 'transcript.jsonl');
    const bigPayload = 'x'.repeat(1_200_000);
    // In transcript_full.jsonl, the turn's USER_INPUT and RUNNING record sit >1 MiB before EOF.
    writeFileSync(fullPath, [
      line(userRecord('大输出轮次')),
      line(taskRunning(1, `${convId}/task-40`)),
      line({ step_index: 2, source: 'MODEL', type: 'CHECKPOINT', status: 'DONE', content: bigPayload }),
      line(plannerStep({ step: 3, content: '等待后台任务。' })),
    ].join(''));
    // Compact sibling truncates the large checkpoint, keeping USER_INPUT + RUNNING within the tail window.
    writeFileSync(compactPath, [
      line(userRecord('大输出轮次')),
      line(taskRunning(1, `${convId}/task-40`)),
      line({ step_index: 2, source: 'MODEL', type: 'CHECKPOINT', status: 'DONE', content: 'x...<truncated>...x', truncated_fields: ['content'] }),
      line(plannerStep({ step: 3, content: '等待后台任务。' })),
    ].join(''));
    expect(hasAntigravityTranscriptPendingTasks(fullPath)).toBe(true);
  });

  it('ignores historical background-task launch lines quoted inside GENERIC DONE foreground output', () => {
    const ghostId = `${convId}/task-673`;
    const realId = `${convId}/task-1070`;
    writeFileSync(path, [
      line(userRecord('好')),
      line(plannerStep({ step: 1, toolCalls: [{ name: 'run_command', args: { CommandLine: 'python3 -c inspect_log' } }] })),
      line({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        content: [
          'Created At: 2026-11-30T17:41:43+08:00',
          'Completed At: 2026-11-30T17:41:48+08:00',
          'Command output:',
          `Tool is running as a background task with task id: ${ghostId}`,
        ].join('\n'),
      }),
      line(plannerStep({ step: 3, toolCalls: [{ name: 'run_command', args: { CommandLine: 'node verify.mjs' } }] })),
      line(taskRunning(4, realId, 'node verify.mjs')),
      line(taskDoneMsg(5, realId)),
      line(plannerStep({ step: 6, content: '回归验证全部通过。' })),
    ].join(''));

    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(false);
    const drained = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
    expect(drained.state.hasPendingTask).toBeUndefined();
    expect(drained.state.pendingTaskIds).toBeUndefined();
    expect(drained.events.filter(event => event.kind === 'assistant_final').map(event => event.text)).toEqual(['回归验证全部通过。']);
  });

  it('never latches hasPendingTask for GENERIC DONE or ERROR records even when content starts with a launch header', () => {
    writeFileSync(path, [
      line(userRecord('检查文件内容与错误输出')),
      line(plannerStep({ step: 1, toolCalls: [{ name: 'read_file', args: { Path: '/tmp/sample.log' } }] })),
      line({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        content: `Tool is running as a background task with task id: ${convId}/task-done-head\n`,
      }),
      line(plannerStep({ step: 3, toolCalls: [{ name: 'run_command', args: { CommandLine: 'grep fail out.log' } }] })),
      line({
        step_index: 4,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'ERROR',
        content: `Created At: 2026-11-30T17:42:00+08:00\nTool is running as a background task with task id: ${convId}/task-err-head\n`,
      }),
      line(plannerStep({ step: 5, content: '已完成排查。' })),
    ].join(''));

    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(false);
    const drained = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
    expect(drained.state.hasPendingTask).toBeUndefined();
    expect(drained.state.pendingTaskIds).toBeUndefined();
    expect(drained.events.filter(event => event.kind === 'assistant_final').map(event => event.text)).toEqual(['已完成排查。']);
  });

  it('keeps an anonymous GENERIC RUNNING record anonymous even when Task Description mentions a task id', () => {
    writeFileSync(path, [
      line(userRecord('运行带 task id 文本的命令')),
      line(plannerStep({ step: 1, toolCalls: [{ name: 'run_command', args: { CommandLine: 'grep "task id: bogus/task-1" out.log' } }] })),
      line({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        content: 'Created At: 2026-11-30T17:43:00+08:00\nTool is running as a background task\nTask Description: grep "task id: bogus/task-1" out.log\n',
      }),
      line(plannerStep({ step: 3, content: '命令执行中。' })),
    ].join(''));

    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);
    const drained = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
    expect(drained.state.hasPendingTask).toBe(true);
    expect(drained.state.hasPendingAnonymousTask).toBe(true);
    expect(drained.state.pendingTaskIds).toBeUndefined();
    expect(drained.events.filter(event => event.kind === 'assistant_final')).toEqual([]);
  });

  it('requires header-line anchoring for legacy status-less GENERIC background-task records', () => {
    writeFileSync(path, [
      line(userRecord('旧格式仅匹配头部行')),
      line({
        step_index: 1,
        source: 'MODEL',
        type: 'GENERIC',
        content: 'Command output:\nTool is running as a background task with task id: legacy/task-quoted\n',
      }),
      line(plannerStep({ step: 2, content: '正文中引用不算后台任务。' })),
    ].join(''));
    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(false);

    writeFileSync(path, [
      line(userRecord('旧格式同行前缀引用')),
      line({
        step_index: 1,
        source: 'MODEL',
        type: 'GENERIC',
        content: 'Command output: Tool is running as a background task with task id: legacy/task-same-line\n',
      }),
      line(plannerStep({ step: 2, content: '同一行前缀引用也不算后台任务。' })),
    ].join(''));
    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(false);
    const sameLineDrained = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
    expect(sameLineDrained.state.hasPendingTask).toBeUndefined();
    expect(sameLineDrained.state.pendingTaskIds).toBeUndefined();
    expect(sameLineDrained.events.filter(event => event.kind === 'assistant_final').map(event => event.text))
      .toEqual(['同一行前缀引用也不算后台任务。']);

    writeFileSync(path, [
      line(userRecord('旧格式头部发起')),
      line({
        step_index: 1,
        source: 'MODEL',
        type: 'GENERIC',
        content: 'Created At: 2026-09-29T03:00:10-07:00\nTool is running as a background task with task id: legacy/task-real\n',
      }),
      line(plannerStep({ step: 2, content: '旧格式真实后台任务等待中。' })),
    ].join(''));
    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);
    const drained = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
    expect(drained.state.hasPendingTask).toBe(true);
    expect(drained.state.pendingTaskIds).toEqual(['legacy/task-real']);
    expect(drained.events.filter(event => event.kind === 'assistant_final')).toEqual([]);
  });
});

describe('paired stat-bounded Antigravity transcript proofs', () => {
  const userRec = (step: number, text: string) => ({
    step_index: step,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>m</ADDITIONAL_METADATA>`,
  });
  const checkpointRec = (step: number) => ({
    step_index: step,
    source: 'SYSTEM',
    type: 'CHECKPOINT',
    status: 'DONE',
    content: '',
  });
  const toolRec = (step: number) => ({
    step_index: step,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    content: '',
    tool_calls: [{ name: 'run_command', args: { CommandLine: 'echo hi' } }],
  });
  const answerRec = (step: number, content = 'All done.') => ({
    step_index: step,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    content,
  });
  const noOutput = (
    transcriptPath: string,
    writtenInput: string,
    opts: Omit<AntigravityNoOutputTurnOptions, 'writeBoundary'> = {},
  ) => antigravityTurnFailedWithoutOutput(transcriptPath, writtenInput, {
    ...opts,
    writeBoundary: { sampledTranscriptPath: transcriptPath, minByteOffset: 0 },
  });

  it('proves clean direct failure on last USER_INPUT with CRLF normalization and multi-hop repeat, and rejects any post-input progress', () => {
    const fullPath = join(dir, 'transcript_full.jsonl');
    const compactPath = join(dir, 'transcript.jsonl');

    // Older completed turn with identical prompt followed by clean repeated failure + CHECKPOINT.
    const cleanPair = [
      line(userRec(1, 'repeat prompt\nline 2')),
      line(toolRec(2)),
      line(answerRec(3, 'old answer')),
      line(userRec(4, 'repeat prompt\nline 2')),
      line(checkpointRec(5)),
    ].join('');
    writeFileSync(fullPath, cleanPair);
    writeFileSync(compactPath, cleanPair);

    expect(noOutput(fullPath, 'repeat prompt\r\nline 2')).toBe(true);
    expect(noOutput(compactPath, 'repeat prompt\nline 2')).toBe(true);
    expect(noOutput(fullPath, 'wrong prompt')).toBe(false);

    // Long prompt truncated in compact sibling still verifies when full matches and step_index aligns.
    const longPrompt = 'L'.repeat(5000);
    writeFileSync(fullPath, line(userRec(10, longPrompt)));
    writeFileSync(compactPath, line({
      ...userRec(10, 'L...<truncated 4000 bytes>...L'),
      truncated_fields: ['content'],
    }));
    expect(noOutput(fullPath, longPrompt)).toBe(true);

    // Reject tool call, assistant text, GENERIC, SYSTEM_MESSAGE, ERROR_MESSAGE, or partial trailing JSON.
    for (const trailing of [
      line(toolRec(6)),
      line(answerRec(6, 'partial answer')),
      line({ step_index: 6, type: 'GENERIC', status: 'DONE', content: 'tool out' }),
      line({ step_index: 6, type: 'SYSTEM_MESSAGE', content: 'notice' }),
      line({ step_index: 6, type: 'ERROR_MESSAGE', content: 'err' }),
      '{"step_index":6,"type":"PLANNER_RESPONSE"',
    ]) {
      writeFileSync(fullPath, line(userRec(5, 'do work')) + trailing);
      writeFileSync(compactPath, line(userRec(5, 'do work')) + trailing);
      expect(noOutput(fullPath, 'do work')).toBe(false);
    }
  });

  it('requires a current write boundary and rejects an older identical clean failure before current input flushes', () => {
    const fullPath = join(dir, 'transcript_full.jsonl');
    const compactPath = join(dir, 'transcript.jsonl');
    const prior = line(userRec(1, 'repeat')) + line(checkpointRec(2));
    const current = line(userRec(3, 'repeat')) + line(checkpointRec(4));
    writeFileSync(fullPath, prior);
    writeFileSync(compactPath, prior);

    expect(antigravityTurnFailedWithoutOutput(fullPath, 'repeat')).toBe(false);
    const eofBoundary = { sampledTranscriptPath: fullPath, minByteOffset: Buffer.byteLength(prior) };
    expect(antigravityTurnFailedWithoutOutput(fullPath, 'repeat', { writeBoundary: eofBoundary })).toBe(false);
    expect(antigravityTurnFailedWithoutOutput(compactPath, 'repeat', { writeBoundary: eofBoundary })).toBe(false);
    // A claimed prior in-flight match must actually exist after the boundary.
    expect(antigravityTurnFailedWithoutOutput(fullPath, 'repeat', {
      writeBoundary: { minByteOffset: 0, skipPriorMatches: 1 },
    })).toBe(false);

    writeFileSync(fullPath, prior + current);
    writeFileSync(compactPath, prior + current);
    expect(antigravityTurnFailedWithoutOutput(fullPath, 'repeat', { writeBoundary: eofBoundary })).toBe(true);
    expect(antigravityTurnFailedWithoutOutput(compactPath, 'repeat', { writeBoundary: eofBoundary })).toBe(true);
    expect(antigravityTurnFailedWithoutOutput(fullPath, 'repeat', {
      writeBoundary: { minByteOffset: 0, skipPriorMatches: 1 },
    })).toBe(true);
  });

  it('rejects dual-log skew, missing sibling, and transient full sibling created+tool+deleted mid-check', () => {
    const fullPath = join(dir, 'transcript_full.jsonl');
    const compactPath = join(dir, 'transcript.jsonl');

    // compact has tool_call while full only has USER_INPUT -> MUST fail closed!
    writeFileSync(fullPath, line(userRec(1, 'do work')));
    writeFileSync(compactPath, line(userRec(1, 'do work')) + line(toolRec(2)));
    expect(noOutput(fullPath, 'do work')).toBe(false);

    // Reverse skew: full has tool_call while compact only has USER_INPUT -> MUST fail closed!
    writeFileSync(fullPath, line(userRec(1, 'do work')) + line(toolRec(2)));
    writeFileSync(compactPath, line(userRec(1, 'do work')));
    expect(noOutput(fullPath, 'do work')).toBe(false);

    // missing full sibling unconditionally fails closed (no compact-only fallback!).
    unlinkSync(fullPath);
    expect(noOutput(compactPath, 'do work')).toBe(false);

    // transient full created with tool call and deleted mid-pair -> fails closed!
    let createdAndDeleted = false;
    const res = noOutput(compactPath, 'do work', {
      onAfterFirstSiblingForTest: () => {
        writeFileSync(fullPath, line(userRec(1, 'do work')) + line(toolRec(2)));
        unlinkSync(fullPath);
        createdAndDeleted = true;
      },
    });
    expect(createdAndDeleted).toBe(true);
    expect(res).toBe(false);
  });

  it('fails closed on deterministic mid-read TOCTOU append of partial tool-call JSON', () => {
    const fullPath = join(dir, 'transcript_full.jsonl');
    const compactPath = join(dir, 'transcript.jsonl');
    const locPrompt = '<message_location message_id="om_B" />\n<user_message>\nrun\n</user_message>';
    const donePair = line(userRec(1, locPrompt)) + line(answerRec(2, 'done'));
    writeFileSync(fullPath, donePair);
    writeFileSync(compactPath, donePair);

    // Control: stable paired transcripts prove completion.
    const control = findCompletedAntigravityTurnIdsPaired(fullPath, [{ turnId: 'om_B' }]);
    expect([...control.completed]).toEqual(['om_B']);
    expect(control.pendingSibling).toBe(false);

    // Race: partial tool-call JSON appended right after read before stability verification!
    let injected = 0;
    const raced = findCompletedAntigravityTurnIdsPaired(fullPath, [{ turnId: 'om_B' }], {
      onAfterReadForTest: readPath => {
        if (readPath === fullPath && injected === 0) {
          injected += 1;
          appendFileSync(fullPath, '{"step_index":3,"type":"PLANNER_RESPONSE","tool_calls":[{"name":"run_command"');
        }
      },
    });
    expect(injected).toBe(1);
    expect([...raced.completed]).toEqual([]);
    expect(raced.pendingSibling).toBe(true);

    // Same deterministic TOCTOU guard on antigravityTurnFailedWithoutOutput.
    const cleanOnly = line(userRec(1, 'do work'));
    writeFileSync(fullPath, cleanOnly);
    writeFileSync(compactPath, cleanOnly);
    let racedNoOutput = 0;
    const noOutRes = noOutput(fullPath, 'do work', {
      onAfterReadForTest: readPath => {
        if (readPath === compactPath && racedNoOutput === 0) {
          racedNoOutput += 1;
          appendFileSync(compactPath, line(toolRec(2)));
        }
      },
    });
    expect(racedNoOutput).toBe(1);
    expect(noOutRes).toBe(false);

    // Direct single-file snapshot stability check: mid-read append must fail closed with unstable-concurrent-write.
    const singlePath = join(dir, 'single-toctou.jsonl');
    writeFileSync(singlePath, donePair);
    const singleRaced = readVerifiedTranscriptSnapshot(singlePath, {
      initialTailBytes: 64 * 1024,
      maxTailBytes: 256 * 1024,
      onAfterReadForTest: () => {
        appendFileSync(singlePath, line(toolRec(3)));
      },
    });
    expect(singleRaced.ok).toBe(false);
    if (!singleRaced.ok) expect(singleRaced.reason).toBe('unstable-concurrent-write');
  });

  it('recovers only a matching paired final after the current write', () => {
    const full = join(dir, 'transcript_full.jsonl');
    const compact = join(dir, 'transcript.jsonl');
    const old = line(userRec(1, '继续')) + line(answerRec(2, 'old'));
    const current = old + line(userRec(3, '继续'));
    const recover = () => recoverAntigravityFinal(full, '继续', {
      sampledTranscriptPath: full, minByteOffset: Buffer.byteLength(old),
    });
    for (const path of [full, compact]) writeFileSync(path, old);
    expect(recover()).toBeUndefined();
    writeFileSync(full, current + line(answerRec(4, 'new')));
    writeFileSync(compact, current + line(answerRec(4, 'different')));
    expect(recover()).toBeUndefined();
    writeFileSync(compact, current + line(answerRec(4, 'new')));
    expect(recover()).toBe('new');
    const duplicate = current + line(answerRec(4, 'new')) + line(userRec(5, '继续')) + line(answerRec(6, 'other'));
    for (const path of [full, compact]) writeFileSync(path, duplicate);
    expect(recover()).toBeUndefined();
    expect(recoverAntigravityFinal(full, '继续', {
      sampledTranscriptPath: full, minByteOffset: Buffer.byteLength(old), skipPriorMatches: 1,
    })).toBe('other');
    for (const path of [full, compact]) writeFileSync(path, current + line({
      ...answerRec(4, 'preface'), tool_calls: [{ name: 'run_command' }],
    }));
    expect(recover()).toBeUndefined();
  });

  it('detects paired answered turn strictly anchored to pre-write boundary and post-refusal timestamp without confusing tool-then-quota or older repeated prompts', () => {
    const fullPath = join(dir, 'transcript_full.jsonl');
    const compactPath = join(dir, 'transcript.jsonl');

    const t1 = Date.parse('2026-11-25T00:00:10.000Z');
    const t2 = Date.parse('2026-11-25T00:05:10.000Z');
    const turn1 = line(userRec(1, '继续')) + line({ ...answerRec(2, 'Turn 1 answer'), created_at: new Date(t1).toISOString() });
    writeFileSync(fullPath, turn1);
    writeFileSync(compactPath, turn1);

    // Missing writeBoundary fails closed.
    expect(antigravityTurnAnsweredInTranscript(fullPath, '继续')).toBe(false);

    // Turn 1 with boundary at byte 0 proves answered.
    expect(antigravityTurnAnsweredInTranscript(fullPath, '继续', {
      writeBoundary: { sampledTranscriptPath: fullPath, minByteOffset: 0 },
      minAnsweredAtMs: t1 - 1000,
    })).toBe(true);

    // Pre-refusal answer timestamp fails closed when refusal happened AFTER the answer.
    expect(antigravityTurnAnsweredInTranscript(fullPath, '继续', {
      writeBoundary: { sampledTranscriptPath: fullPath, minByteOffset: 0 },
      minAnsweredAtMs: t1 + 1000,
    })).toBe(false);

    // Repeated Turn 2 before Turn 2 flushes to disk: writeBoundary alone (even without minAnsweredAtMs) MUST NOT match Turn 1!
    const turn2Offset = Buffer.byteLength(turn1, 'utf8');
    expect(antigravityTurnAnsweredInTranscript(fullPath, '继续', {
      writeBoundary: { sampledTranscriptPath: fullPath, minByteOffset: turn2Offset },
    })).toBe(false);
    expect(antigravityTurnAnsweredInTranscript(fullPath, '继续', {
      writeBoundary: { sampledTranscriptPath: fullPath, minByteOffset: turn2Offset },
      minAnsweredAtMs: t2 - 1000,
    })).toBe(false);

    // Once Turn 2 flushes and answers AFTER refusal timestamp, it returns true.
    const turn2 = line(userRec(3, '继续')) + line({ ...answerRec(4, 'Turn 2 recovered'), created_at: new Date(t2).toISOString() });
    writeFileSync(fullPath, turn1 + turn2);
    writeFileSync(compactPath, turn1 + turn2);
    expect(antigravityTurnAnsweredInTranscript(fullPath, '继续', {
      writeBoundary: { sampledTranscriptPath: fullPath, minByteOffset: turn2Offset },
      minAnsweredAtMs: t2 - 1000,
    })).toBe(true);

    // Tool call followed by quota (no final answer) -> NOT answered.
    const toolThenQuota = line(userRec(1, 'do work')) + line(toolRec(2));
    writeFileSync(fullPath, toolThenQuota);
    writeFileSync(compactPath, toolThenQuota);
    expect(antigravityTurnAnsweredInTranscript(fullPath, 'do work', {
      writeBoundary: { sampledTranscriptPath: fullPath, minByteOffset: 0 },
    })).toBe(false);
  });

  it('reconciles compact-truncated plain-text USER_INPUT via unique full step_index alignment without sibling-skew', () => {
    const fullPath = join(dir, 'transcript_full.jsonl');
    const compactPath = join(dir, 'transcript.jsonl');
    const longPrompt = 'LONG_PLAIN_PROMPT_' + 'P'.repeat(4500);
    writeFileSync(fullPath, line(userRec(1, longPrompt)) + line(answerRec(2, 'done')));
    writeFileSync(compactPath, line({
      ...userRec(1, 'LONG_PLAIN_PROMPT_<truncated 4000 bytes>'),
      truncated_fields: ['content'],
    }) + line(answerRec(2, 'done')));

    const res = findCompletedAntigravityTurnIdsPaired(fullPath, [{
      turnId: 'schedule:long-plain',
      submittedText: longPrompt,
    }]);
    expect([...res.completed]).toEqual(['schedule:long-plain']);
    expect(res.pendingSibling).toBe(false);

    // Mismatched step_index between compact and full fails closed!
    writeFileSync(compactPath, line({
      ...userRec(99, 'LONG_PLAIN_PROMPT_<truncated 4000 bytes>'),
      truncated_fields: ['content'],
    }) + line(answerRec(100, 'done')));
    const bad = findCompletedAntigravityTurnIdsPaired(fullPath, [{
      turnId: 'schedule:long-plain',
      submittedText: longPrompt,
    }]);
    expect([...bad.completed]).toEqual([]);
  });

  it('maps full byte offsets to compact byte offsets with step_index verification', () => {
    const fullPath = join(dir, 'transcript_full.jsonl');
    const compactPath = join(dir, 'transcript.jsonl');
    const full1 = line(userRec(1, 'X'.repeat(200)));
    const full2 = line(answerRec(2, 'Y'.repeat(200)));
    const compact1 = line({ ...userRec(1, 'X...<truncated>...X'), truncated_fields: ['content'] });
    const compact2 = line({ ...answerRec(2, 'Y...<truncated>...Y'), truncated_fields: ['content'] });
    writeFileSync(fullPath, full1 + full2);
    writeFileSync(compactPath, compact1 + compact2);

    const mapped = mapAntigravityFullOffsetToCompact(fullPath, Buffer.byteLength(full1, 'utf8'), compactPath);
    expect(mapped).toBe(Buffer.byteLength(compact1, 'utf8'));
    expect(resolveAntigravityCandidateMinByteOffset(
      { minByteOffset: Buffer.byteLength(full1, 'utf8'), sampledTranscriptPath: fullPath },
      compactPath,
    )).toBe(Buffer.byteLength(compact1, 'utf8'));

    // Mismatched step_index fails closed.
    writeFileSync(compactPath, line(userRec(99, 'mismatch')) + compact2);
    expect(mapAntigravityFullOffsetToCompact(fullPath, Buffer.byteLength(full1, 'utf8'), compactPath)).toBeUndefined();
  });
});

describe('Antigravity preempted one-shot schedule timer settlement', () => {
  const convId = 'conv-timer-preempt';
  const BEFORE_MS = Date.parse('2026-12-01T18:00:00Z');
  const ts = (offsetSec: number) => new Date(BEFORE_MS - (300 - offsetSec) * 1000).toISOString();

  const userRec = (step: number, text: string, offsetSec = 0) => ({
    step_index: step,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: ts(offsetSec),
    content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
  });
  const plannerRec = (step: number, opts: { content?: string; toolCalls?: any[] }, offsetSec = 1) => ({
    step_index: step,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: ts(offsetSec),
    ...(opts.content !== undefined ? { content: opts.content } : {}),
    ...(opts.toolCalls ? { tool_calls: opts.toolCalls } : {}),
  });
  const bgRunningRec = (step: number, taskId: string, desc: string, offsetSec = 2) => ({
    step_index: step,
    source: 'MODEL',
    type: 'GENERIC',
    status: 'RUNNING',
    created_at: ts(offsetSec),
    content: `Created At: ${ts(offsetSec)}\nTool is running as a background task with task id: ${taskId}\nTask Description: ${desc}\n`,
  });
  const sysMsgRec = (step: number, sender: string, body: string, opts: { priority?: string; offsetSec?: number } = {}) => ({
    step_index: step,
    source: 'SYSTEM',
    type: 'SYSTEM_MESSAGE',
    status: 'DONE',
    created_at: ts(opts.offsetSec ?? 10),
    content: [
      'The following is a <SYSTEM_MESSAGE> not actually sent by the user.',
      '',
      '<SYSTEM_MESSAGE>',
      `[Message] timestamp=${ts(opts.offsetSec ?? 10)} sender=${sender} priority=${opts.priority ?? 'MESSAGE_PRIORITY_HIGH'} content=${body}`,
      '</SYSTEM_MESSAGE>',
    ].join('\n'),
  });
  const scheduleCall = (args: Record<string, unknown>, compactEncoded = false) => ({
    name: 'schedule',
    args: compactEncoded
      ? Object.fromEntries(Object.entries(args).map(([k, v]) => [k, JSON.stringify(v)]))
      : args,
  });

  function drainIncrementally(
    filePath: string,
    records: any[],
    opts: { adoptMode?: boolean; flushAtEnd?: boolean } = {},
  ) {
    writeFileSync(filePath, '');
    let offset = 0;
    let state: AntigravityTranscriptState = {};
    const events: ReturnType<typeof drainAntigravityTranscript>['events'] = [];
    for (const rec of records) {
      appendFileSync(filePath, line(rec));
      const drained = drainAntigravityTranscript(filePath, offset, state, { adoptMode: opts.adoptMode });
      offset = drained.newOffset;
      state = JSON.parse(JSON.stringify(drained.state));
      events.push(...drained.events);
    }
    if (opts.flushAtEnd) {
      const flushed = drainAntigravityTranscript(filePath, offset, state, {
        adoptMode: opts.adoptMode,
        flushTrailingFinal: true,
      });
      offset = flushed.newOffset;
      state = flushed.state;
      events.push(...flushed.events);
    }
    return { offset, state, events };
  }

  describe('server restart stop notice', () => {
    const notice = '[Notice] All your subagents and background tasks have been stopped due to server restart. '
      + 'If you want a subagent to continue working, it needs to be revived by sending it a new message. '
      + 'If resuming work, please check on status and restart as needed.';
    const stop = (step: number) => sysMsgRec(step, 'system', notice, { priority: 'MESSAGE_PRIORITY_LOW', offsetSec: step });
    const header = `[Message] timestamp=${ts(5)} sender=system priority=MESSAGE_PRIORITY_LOW content=${notice}`;
    const envelope = `<SYSTEM_MESSAGE>\n${header}\n</SYSTEM_MESSAGE>`;
    const shortPreamble = 'The following is a <SYSTEM_MESSAGE> not actually sent by the user.';
    const fullPreamble = shortPreamble + ' It is provided by the system as important information to pay attention to.';
    const fullNotice = `${fullPreamble}\n\n${envelope}`;
    const launch = (step: number, name: string) => [
      plannerRec(step, { toolCalls: [toolCall('run_command'), toolCall('invoke_subagent')] }, step),
      bgRunningRec(step + 1, `work/task-${name}`, 'build', step + 1),
      {
        step_index: step + 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: ts(step + 2),
        content: `Created the following subagent:\n{"conversationId":"agent-${name}"}`,
      },
    ];

    it.each([
      ['full native preamble', fullNotice],
      ['full native preamble with CRLF and surrounding whitespace', [
        ' \t', `${fullPreamble} \t`, '', '\t<SYSTEM_MESSAGE> ', `  ${header}`, '</SYSTEM_MESSAGE> ', '',
      ].join('\r\n')],
      ['short preamble', `${shortPreamble}\n${envelope}`],
      ['bare envelope', envelope],
      ['raw message', header],
    ])('unblocks a later folded reply on consecutive cold wakes with %s', (_label, content) => {
      expect(parseAntigravitySystemMessage(content)).toMatchObject({ sender: 'system', payload: notice, serverRestart: true });
      writeFileSync(path, [
        userRec(0, 'Start background work'), ...launch(1, 'old'),
        userRec(4, 'Follow up', 4), { ...stop(5), content }, plannerRec(6, { content: 'Follow-up answer' }, 6),
      ].map(line).join(''));

      for (const beforeMs of [BEFORE_MS, BEFORE_MS + 60_000]) {
        const scan = drainAntigravityTranscriptForRestartScan(path, 0, beforeMs);
        expect(antigravityRestartTurnOpen(scan, beforeMs)).toBe(false);
        expect(scan.flushedTrailingFinal).toBeDefined();
        expect(scan.events.filter(e => e.kind === 'assistant_final').map(e => e.text)).toEqual(['Follow-up answer']);
      }
    });

    it('keeps a settled answer when the notice lands last and leaves an unanswered request open', () => {
      writeFileSync(path, [userRec(0, 'Check status'), stop(2)].map(line).join(''));
      const unanswered = drainAntigravityTranscriptForRestartScan(path, 0, BEFORE_MS);
      expect(antigravityRestartTurnOpen(unanswered, BEFORE_MS)).toBe(true);
      writeFileSync(path, [
        userRec(0, 'Check status'), plannerRec(1, { content: 'All clear' }, 1), stop(2),
      ].map(line).join(''));
      const answered = drainAntigravityTranscriptForRestartScan(path, 0, BEFORE_MS);
      expect(antigravityRestartTurnOpen(answered, BEFORE_MS)).toBe(false);
      const live = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
      expect(live.events.filter(e => e.kind === 'assistant_final').map(e => e.text)).toEqual(['All clear']);
    });

    it('releases current waits across drains and tracks work launched after the notice', () => {
      const before = drainIncrementally(path, [
        userRec(0, 'Start background work'), ...launch(1, 'old'), plannerRec(4, { content: 'Still waiting' }, 4),
      ]);
      expect(before.state.pendingTaskIds).toEqual(['work/task-old']);
      expect(before.state.pendingSubagentIds).toEqual(['agent-old']);
      appendFileSync(path, line(stop(5)));
      const stopped = drainAntigravityTranscript(path, before.offset, before.state, { flushTrailingFinal: true });
      expect(hasAntigravityPendingTasks(stopped.state)).toBe(false);
      expect(hasAntigravityTranscriptPendingTasks(path)).toBe(false);
      expect(stopped.events.filter(e => e.kind === 'assistant_final')).toEqual([]);

      appendFileSync(path, launch(6, 'new').map(line).join(''));
      const resumed = drainAntigravityTranscript(path, stopped.newOffset, stopped.state);
      expect(resumed.state.pendingTaskIds).toEqual(['work/task-new']);
      expect(resumed.state.pendingSubagentIds).toEqual(['agent-new']);
      expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);
      const open = drainAntigravityTranscriptForRestartScan(path, 0, BEFORE_MS);
      expect(antigravityRestartTurnOpen(open, BEFORE_MS)).toBe(true);
      appendFileSync(path, [
        sysMsgRec(9, 'work/task-new', 'Build finished'), sysMsgRec(10, 'agent-new', 'Checks passed'),
        plannerRec(11, { content: 'Finished after restart' }, 11),
      ].map(line).join(''));
      const settled = drainAntigravityTranscript(path, resumed.newOffset, resumed.state, { flushTrailingFinal: true });
      expect(settled.events.filter(e => e.kind === 'assistant_final').map(e => e.text)).toEqual(['Finished after restart']);
      const closed = drainAntigravityTranscriptForRestartScan(path, 0, BEFORE_MS);
      expect(antigravityRestartTurnOpen(closed, BEFORE_MS)).toBe(false);
    });

    it.each([
      ['a subagent forwarding the notice', sysMsgRec(4, 'reporter', notice)],
      ['a system reminder quoting the notice', sysMsgRec(4, 'system', `Reminder: ${notice}`)],
      ['a headerless report quoting sender metadata', {
        ...stop(4), content: `[Message] ${notice} sender=system`,
      }],
      ['a raw subagent report quoting a complete system envelope', {
        ...stop(4),
        content: `[Message] sender=reporter priority=MESSAGE_PRIORITY_LOW content=Received this report:\n${fullNotice}`,
      }],
      ['tool output quoting a native envelope', { ...stop(4), content: `Tool output:\n${fullNotice}` }],
      ['a non-native continuation of the preamble', {
        ...stop(4), content: `${shortPreamble} Here is a copy of an earlier notice.\n${envelope}`,
      }],
    ] as const)('keeps unrelated work open for %s', (_label, message) => {
      expect(parseAntigravitySystemMessage(message.content).serverRestart).toBe(false);
      writeFileSync(path, [
        userRec(0, 'Start background work'), ...launch(1, 'old'), message, plannerRec(5, { content: 'Waiting' }, 12),
      ].map(line).join(''));
      const drained = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
      expect(drained.state.pendingTaskIds).toEqual(['work/task-old']);
      expect(drained.state.pendingSubagentIds).toEqual(['agent-old']);
      expect(drained.events.filter(e => e.kind === 'assistant_final')).toEqual([]);
      appendFileSync(path, [
        userRec(6, 'Follow up', 13), plannerRec(7, { content: 'Follow-up answer' }, 14),
      ].map(line).join(''));
      const scan = drainAntigravityTranscriptForRestartScan(path, 0, BEFORE_MS);
      expect(antigravityRestartTurnOpen(scan, BEFORE_MS)).toBe(true);
    });

    it('keeps a stop-only tail window closed when the opening records are outside the scan', () => {
      const prefix = [userRec(0, 'Check status'), plannerRec(1, { content: 'Done' })].map(line).join('');
      writeFileSync(path, prefix + line(stop(2)));
      const scan = drainAntigravityTranscriptForRestartScan(path, Buffer.byteLength(prefix), BEFORE_MS);
      expect(scan.hasUnclosedTailActivity).toBe(false);
      expect(antigravityRestartTurnOpen(scan, BEFORE_MS)).toBe(false);
    });

    it.each(['live', 'cold'])('keeps a senderless cancellation ambiguous between a folded and an anonymous command (%s)', mode => {
      const id = 'work/task-build';
      writeFileSync(path, [
        userRec(0, 'Start build'), bgRunningRec(1, id, 'build'), userRec(2, 'Check again'),
        { ...bgRunningRec(3, '', ''), content: 'Tool is running as a background task' },
        { ...sysMsgRec(4, 'system', ''), content: 'Task was cancelled' },
        plannerRec(5, { content: 'Checking the new command' }),
      ].map(line).join(''));
      const drain = () => mode === 'live' ? drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true })
        : drainAntigravityTranscriptForRestartScan(path, 0, BEFORE_MS);
      const pending = drain();
      expect(pending.state.hasPendingAnonymousTask).toBe(true);
      expect(pending.events.filter(e => e.kind === 'assistant_final')).toEqual([]);
      appendFileSync(path, [
        sysMsgRec(6, id, 'Build finished'), { ...sysMsgRec(7, 'system', ''), content: 'Task was cancelled' },
        plannerRec(8, { content: 'Commands settled' }),
      ].map(line).join(''));
      expect(drain().events.filter(e => e.kind === 'assistant_final').map(e => e.text)).toEqual(['Commands settled']);
    });

    it('releases the sole folded command before a later anonymous command is cancelled', () => {
      writeFileSync(path, [
        userRec(0, 'Start build'), bgRunningRec(1, 'work/task-build', 'build'), userRec(2, 'Check again'),
        { ...sysMsgRec(3, 'system', ''), content: 'Task was cancelled' },
        { ...bgRunningRec(4, '', ''), content: 'Tool is running as a background task' },
        { ...sysMsgRec(5, 'system', ''), content: 'Task was cancelled' }, plannerRec(6, { content: 'Done' }),
      ].map(line).join(''));
      for (const result of [drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true }),
        drainAntigravityTranscriptForRestartScan(path, 0, BEFORE_MS)]) {
        expect(result.state.foldedCommandRuns).toBeUndefined();
        expect(result.events.filter(e => e.kind === 'assistant_final').map(e => e.text)).toEqual(['Done']);
      }
    });

    it('keeps a senderless cancellation ambiguous across the cold scan cursor', () => {
      const marked = drainIncrementally(path, [
        userRec(0, 'Build first'), bgRunningRec(1, 'work/task-first', 'build'), userRec(2, 'Build next'),
      ]);
      appendFileSync(path, [
        bgRunningRec(3, 'work/task-next', 'build'), userRec(4, 'Check again'),
        { ...sysMsgRec(5, 'system', ''), content: 'Task was cancelled' }, plannerRec(6, { content: 'Checking both' }),
      ].map(line).join(''));
      const scan = drainAntigravityTranscriptForRestartScan(path, marked.offset, BEFORE_MS, marked.state);
      expect(antigravityRestartTurnOpen(scan, BEFORE_MS)).toBe(true);
      expect(scan.flushedTrailingFinal).toBeUndefined();
    });

    it('delivers the cold-scan final after a folded command reports its stop late', () => {
      const oldId = 'work/task-old';
      const first = drainIncrementally(path, [
        userRec(0, 'Run build'), bgRunningRec(1, oldId, 'build'),
        userRec(2, 'Follow up', 2), plannerRec(3, { content: 'Follow-up answer' }, 3),
      ]);
      appendFileSync(path, [stop(4), sysMsgRec(5, oldId, 'Command stopped')].map(line).join(''));
      const scan = drainAntigravityTranscriptForRestartScan(path, 0, BEFORE_MS);
      expect(antigravityRestartTurnOpen(scan, BEFORE_MS)).toBe(false);
      expect(scan.flushedTrailingFinal).toBeDefined();
      const live = drainAntigravityTranscript(path, first.offset, first.state, {
        flushTrailingFinal: true, expectedTrailingFinal: scan.flushedTrailingFinal,
      });
      expect(live.events.filter(e => e.kind === 'assistant_final')).toMatchObject([
        { uuid: scan.flushedTrailingFinal!.uuid, text: 'Follow-up answer' },
      ]);
      expect(live.events.some(e => e.kind === 'cot' && e.assistantMessage === 'Follow-up answer')).toBe(false);
    });

    it.each(['progress', 'completion', 'kill'])('settles only outstanding folded commands after %s', action => {
      const taskId = 'work/task-old';
      const update = action === 'kill'
        ? plannerRec(3, { toolCalls: [{ name: 'manage_task', args: { Action: 'kill', TaskId: taskId } }] }, 3)
        : sysMsgRec(3, taskId, action === 'progress' ? 'Background command is still running after 30s: build' : 'Command done');
      const records = [userRec(0, 'Build'), bgRunningRec(1, taskId, 'build'), userRec(2, 'Follow up', 2), update,
        plannerRec(4, { content: 'Follow-up answer' }, 4)];
      const next = drainIncrementally(path, records, { flushAtEnd: true });
      expect(next.events.filter(e => e.kind === 'assistant_final').map(e => e.text)).toEqual(['Follow-up answer']);
      appendFileSync(path, line(stop(5)));
      const stopped = drainAntigravityTranscript(path, next.offset, next.state);
      const scan = drainAntigravityTranscriptForRestartScan(path, 0, BEFORE_MS);
      for (const state of [stopped.state, scan.state]) {
        expect(state.releasedOrphanTaskIds?.includes(taskId) ?? false).toBe(action === 'progress');
      }
    });

    it('keeps an undescribed folded command through a progress notice and isolates its late completion', () => {
      const id = 'work/task-old';
      const first = drainIncrementally(path, [
        userRec(0, 'Start command'),
        { ...bgRunningRec(1, id, ''), content: `Tool is running as a background task with task id: ${id}` },
        userRec(2, 'Follow up', 2),
        sysMsgRec(3, id, 'Background command is still running after 30s: build'),
        plannerRec(4, { content: 'Follow-up answer' }, 4),
      ]);
      const waiting = drainAntigravityTranscriptForRestartScan(path, 0, BEFORE_MS);
      expect(antigravityRestartTurnOpen(waiting, BEFORE_MS)).toBe(true);
      appendFileSync(path, [
        stop(5),
        { ...bgRunningRec(6, '', ''), content: 'Tool is running as a background task' },
        sysMsgRec(7, id, 'Command stopped'),
        plannerRec(8, { content: 'Waiting for the new command' }, 8),
      ].map(line).join(''));
      const late = drainAntigravityTranscript(path, first.offset, first.state, { flushTrailingFinal: true });
      const scan = drainAntigravityTranscriptForRestartScan(path, 0, BEFORE_MS);
      for (const result of [late, scan]) {
        expect(result.state.hasPendingAnonymousTask).toBe(true);
        expect(result.events.some(e => e.kind === 'assistant_final' && e.text === 'Waiting for the new command')).toBe(false);
      }
    });

    it('keeps a late-confirmed timer launch step while shared-server attribution is blocked', () => {
      const id = 'work/task-timer';
      writeFileSync(path, [
        userRec(0, 'First turn'), userRec(1, 'Overlapping turn', 1),
        bgRunningRec(8, id, 'Timer: 30s, Prompt: Check', 8),
        plannerRec(7, { toolCalls: [scheduleCall({ DurationSeconds: 30, Prompt: 'Check' })] }, 7),
      ].map(line).join(''));
      const options = { sharedServerMode: true };
      const before = drainAntigravityTranscript(path, 0, {}, options);
      expect(before.state.sharedTurnAttributionBlocked).toBe(true);
      expect(before.state.oneShotScheduleTaskIds).toEqual([id]);
      expect(before.events.some(e => e.kind === 'scheduled_task_created')).toBe(false);
      appendFileSync(path, line(stop(5)));
      const older = drainAntigravityTranscript(path, before.newOffset, before.state, options);
      expect(older.state.activeDaemonTaskIds).toEqual([id]);
      expect(older.events.some(e => e.kind === 'scheduled_task_retired')).toBe(false);
      appendFileSync(path, line(stop(10)));
      const newer = drainAntigravityTranscript(path, older.newOffset, older.state, options);
      expect(newer.events.filter(e => e.kind === 'scheduled_task_retired')).toMatchObject([{ scheduledTaskId: id }]);
    });

    it('keeps a new any-condition timer armed when a stopped folded command reports late', () => {
      const oldId = 'work/task-old';
      const timerId = 'work/task-timer';
      const before = drainIncrementally(path, [
        userRec(0, 'Run build'), bgRunningRec(1, oldId, 'build'),
        userRec(2, 'Set a timer', 2), stop(3),
        plannerRec(4, { toolCalls: [scheduleCall({ DurationSeconds: 30, TimerCondition: 'any', Prompt: 'Check' })] }, 4),
        bgRunningRec(5, timerId, 'Timer: 30s, Prompt: Check', 5),
        plannerRec(6, { content: 'Timer armed' }, 6),
      ]);
      appendFileSync(path, line(sysMsgRec(7, oldId, 'Command stopped')));
      const late = drainAntigravityTranscript(path, before.offset, before.state);
      expect(late.state.oneShotScheduleTaskIds).toEqual([timerId]);
      expect(late.events.some(e => e.kind === 'scheduled_task_retired')).toBe(false);

      appendFileSync(path, line(sysMsgRec(8, timerId, 'Check')));
      const tick = drainAntigravityTranscript(path, late.newOffset, late.state);
      expect(tick.events.filter(e => e.kind === 'scheduled_turn_start')).toMatchObject([{ scheduledTaskId: timerId }]);
      expect(tick.events.filter(e => e.kind === 'scheduled_task_retired')).toMatchObject([{ scheduledTaskId: timerId }]);
    });

    it('accepts the new completion when a stopped command ID is reused', () => {
      const id = 'work/task-1';
      const fresh = drainIncrementally(path, [
        userRec(0, 'Run build'), bgRunningRec(1, id, 'build'), stop(2), userRec(3, 'Retry', 3),
        bgRunningRec(4, id, 'retry', 4), plannerRec(5, { content: 'Retry in progress' }, 5),
      ]);
      expect(fresh.state.pendingTaskIds).toEqual([id]);
      appendFileSync(path, [
        sysMsgRec(6, id, 'Retry completed'), plannerRec(7, { content: 'Retry succeeded' }, 7),
      ].map(line).join(''));
      const done = drainAntigravityTranscript(path, fresh.offset, fresh.state, { flushTrailingFinal: true });
      expect(hasAntigravityPendingTasks(done.state)).toBe(false);
      expect(done.events.filter(e => e.kind === 'assistant_final').map(e => e.text)).toEqual(['Retry succeeded']);
      const scan = drainAntigravityTranscriptForRestartScan(path, 0, BEFORE_MS);
      expect(antigravityRestartTurnOpen(scan, BEFORE_MS)).toBe(false);
      expect(scan.events.filter(e => e.kind === 'assistant_final').map(e => e.text)).toEqual(['Retry succeeded']);
    });

    it('uses the newer owner only for unindexed waits identified as turn-local', () => {
      writeFileSync(path, line(stop(8)));
      const command = 'work/task-build';
      const daemon = 'work/task-watch';
      const legacy: AntigravityTranscriptState = {
        currentUserInputStep: 10, hasOpenTurn: true,
        hasPendingTask: true, taskRuns: [{ taskId: command }],
        activeDaemonTaskIds: [daemon], currentTurnDaemonTaskIds: [daemon], pendingSubagentIds: ['agent-new'],
      };
      const { state } = drainAntigravityTranscript(path, 0, legacy);
      expect(state.releasedOrphanTaskIds).toContain(command);
      expect(state.hasPendingTask).toBeUndefined();
      expect(state.pendingSubagentIds).toEqual(['agent-new']);
      expect(state.activeDaemonTaskIds).toEqual([daemon]);
      const anonymous = drainAntigravityTranscript(path, 0, {
        currentUserInputStep: 10, hasOpenTurn: true, hasPendingTask: true, hasPendingAnonymousTask: true,
      });
      expect(anonymous.state.hasPendingAnonymousTask).toBe(true);
    });

    it.each(['before', 'after'])('protects a new anonymous wait when the follow-up input arrives %s the stop', order => {
      const oldId = 'work/task-old';
      const fresh = {
        step_index: 5, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', created_at: ts(5),
        content: 'Tool is running as a background task',
      };
      const before = drainIncrementally(path, [
        userRec(0, 'Run first command'), bgRunningRec(1, oldId, 'build'),
        ...(order === 'before'
          ? [userRec(2, 'Run next command', 2), stop(3)]
          : [stop(2), userRec(3, 'Run next command', 3)]),
        fresh,
      ]);
      appendFileSync(path, [
        sysMsgRec(6, oldId, 'Command stopped'), plannerRec(7, { content: 'Waiting for new command' }, 7),
      ].map(line).join(''));
      const late = drainAntigravityTranscript(path, before.offset, before.state, { flushTrailingFinal: true });
      expect(hasAntigravityPendingTasks(late.state)).toBe(true);
      expect(late.events.some(e => e.kind === 'assistant_final')).toBe(false);
      expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);
      expect(antigravityRestartTurnOpen(drainAntigravityTranscriptForRestartScan(path, 0, BEFORE_MS), BEFORE_MS)).toBe(true);

      appendFileSync(path, [
        sysMsgRec(8, 'work/task-new', 'Command finished'), plannerRec(9, { content: 'New command done' }, 9),
      ].map(line).join(''));
      const done = drainAntigravityTranscript(path, late.newOffset, late.state, { flushTrailingFinal: true });
      expect(done.events.filter(e => e.kind === 'assistant_final').map(e => e.text)).toEqual(['New command done']);
    });

    it.each(['notice arrives first', 'notice arrives last'])('uses launch steps when %s', order => {
      const old = launch(1, 'old');
      const newer = launch(7, 'new');
      const earlyNotice = order === 'notice arrives first';
      const before = drainIncrementally(path, [
        userRec(0, 'Run checks'), ...(earlyNotice ? [stop(5)] : [...old, ...newer]),
      ]);
      appendFileSync(path, (earlyNotice ? [...old, ...newer] : [stop(5)]).map(line).join(''));
      const observed = drainAntigravityTranscript(path, before.offset, before.state);
      expect(observed.state.pendingTaskIds).toEqual(['work/task-new']);
      expect(observed.state.pendingSubagentIds).toEqual(['agent-new']);

      appendFileSync(path, [
        sysMsgRec(10, 'work/task-new', 'Command done'), sysMsgRec(11, 'agent-new', 'Agent done'),
        plannerRec(12, { content: 'Checks finished' }, 12),
      ].map(line).join(''));
      const done = drainAntigravityTranscript(path, observed.newOffset, observed.state, { flushTrailingFinal: true });
      expect(done.events.filter(e => e.kind === 'assistant_final').map(e => e.text)).toEqual(['Checks finished']);
      const scan = drainAntigravityTranscriptForRestartScan(path, 0, BEFORE_MS);
      expect(antigravityRestartTurnOpen(scan, BEFORE_MS)).toBe(false);
    });

    describe('restored schedule anchors', () => {
      const cronId = 'work/task-cron';
      const anchor = 'saved-reply-target';
      const createCron = (step: number) => [
        plannerRec(step, { toolCalls: [
          scheduleCall({ CronExpression: '*/5 * * * *', IsDaemon: true, Prompt: 'Check status' }),
        ] }, step),
        bgRunningRec(step + 1, cronId, 'Cron: */5 * * * *, Prompt: Check status', step + 1),
      ];
      function restoredQueue(taskId = cronId) {
        const queue = new CodexBridgeQueue();
        queue.restoreScheduledTaskAnchors(new Map([[taskId, anchor]]));
        return queue;
      }

      it.each(['same drain', 'read flush', 'idle flush'])('retains ordinary cursor launch steps through an explicit input (%s)', window => {
        const oldId = 'work/task-old';
        const newId = 'work/task-new';
        const before = drainIncrementally(path, [
          userRec(205, 'Schedule checks'), plannerRec(206, { toolCalls: [oldId, newId].map(id =>
            scheduleCall({ CronExpression: '*/5 * * * *', IsDaemon: true, Prompt: id })) }),
          bgRunningRec(207, oldId, 'Cron: */5 * * * *, Prompt: ' + oldId),
          bgRunningRec(208, newId, 'Cron: */5 * * * *, Prompt: ' + newId),
        ]);
        const journal = join(dir, 'ordinary.json');
        writeBridgeTurnJournal(journal, [{ turnId: 'follow-up', jsonlPath: path, markTimeMs: BEFORE_MS,
          offsetAtMark: before.offset, antigravityCursor: antigravityCursorFromState(before.state) }]);
        const queue = new CodexBridgeQueue();
        const anchors = join(dir, 'anchors.json');
        upsertScheduledTaskAnchor(anchors, oldId, 'old-origin');
        upsertScheduledTaskAnchor(anchors, newId, 'new-origin');
        queue.restoreScheduledTaskAnchors(readScheduledTaskAnchors(anchors));
        const options = { knownScheduledTaskIds: queue.scheduledTaskIds() };
        const mark = readBridgeTurnJournal(journal)[0]!;
        let state: AntigravityTranscriptState = mark.antigravityCursor!;
        expect(state.backgroundLaunchSteps).toEqual({ [oldId]: 207, [newId]: 208 });
        expect(state.activeDaemonTaskIds).toBeUndefined();
        let offset = mark.offsetAtMark;
        appendFileSync(path, line(userRec(245, 'Follow up')));
        if (window !== 'same drain') {
          appendFileSync(path, line(plannerRec(246, { content: 'Checks scheduled' })));
          const reply = drainAntigravityTranscript(path, offset, state, { ...options, flushTrailingFinal: window === 'read flush' });
          const quiet = window === 'read flush' ? reply
            : drainAntigravityTranscript(path, reply.newOffset, reply.state, { ...options, flushTrailingFinal: true });
          expect(quiet.events.filter(e => e.kind === 'assistant_final').map(e => e.text)).toEqual(['Checks scheduled']);
          state = quiet.state;
          offset = quiet.newOffset;
        }
        appendFileSync(path, line(stop(207)));
        const replay = drainAntigravityTranscript(path, offset, state, options);
        expect(replay.events.filter(e => e.kind === 'scheduled_task_retired').map(e => e.scheduledTaskId)).toEqual([oldId]);
        queue.absorb(replay.events);
        expect(queue.scheduledTaskAnchor(newId)).toBe('new-origin');
        expect(replay.state.backgroundLaunchSteps).toEqual({ [newId]: 208 });
      });

      describe('restored one-shot timer', () => {
        const timerId = 'work/task-timer';
        const planner = plannerRec(7, { toolCalls: [
          scheduleCall({ DurationSeconds: 30, Prompt: 'Check', TimerCondition: 'any' }),
        ] }, 7);
        const running = bgRunningRec(8, timerId, 'Timer: 30s, Prompt: Check', 8);
        const agentWake = sysMsgRec(9, 'agent-1', 'Checks finished', { offsetSec: 9 });
        const tick = sysMsgRec(10, timerId, 'Check', { offsetSec: 10 });

        function replay(window: object[], beforeOffset: object[] = []) {
          const prefix = [userRec(0, 'Schedule a check'), ...beforeOffset].map(line).join('');
          writeFileSync(path, prefix + window.map(line).join(''));
          const queue = restoredQueue(timerId);
          const { events, state, newOffset } = drainAntigravityTranscript(path, Buffer.byteLength(prefix), {}, {
            knownScheduledTaskIds: queue.scheduledTaskIds(),
          });
          queue.absorb(events);
          return { events: events.filter(e => e.scheduledTaskId === timerId), state, queue, newOffset };
        }

        it.each([
          { label: 'the planner arrives after RUNNING', beforeOffset: [], window: [running, planner, tick] },
          { label: 'the planner precedes the recovery offset', beforeOffset: [planner], window: [running, tick] },
        ])('fires once and retires its anchor when $label', ({ beforeOffset, window }) => {
          const { events, state, queue } = replay(window, beforeOffset);
          expect(events.filter(e => e.kind !== 'scheduled_task_created').map(e => e.kind))
            .toEqual(['scheduled_turn_start', 'scheduled_task_retired']);
          expect(state.activeDaemonTaskIds).toBeUndefined();
          expect(queue.scheduledTaskIds().has(timerId)).toBe(false);
        });

        it.each([
          { label: 'after', window: [running, planner, agentWake] },
          { label: 'before', window: [running, agentWake, planner] },
        ])('retires on a qualifying wake written $label the late planner', ({ window }) => {
          const { events, state, queue } = replay(window);
          expect(events.filter(e => e.kind !== 'scheduled_task_created').map(e => e.kind)).toEqual(['scheduled_task_retired']);
          expect(state.activeDaemonTaskIds).toBeUndefined();
          expect(queue.scheduledTaskIds().has(timerId)).toBe(false);
        });

        it('applies a late condition after quiet flush without reopening ownership of the timer', () => {
          const before = replay([running, plannerRec(9, { content: 'Timer armed' }, 9)]);
          const quiet = drainAntigravityTranscript(path, before.newOffset, before.state, { flushTrailingFinal: true });
          expect(quiet.events.map(e => e.kind)).toEqual(['assistant_final']);
          appendFileSync(path, line(planner));
          const late = drainAntigravityTranscript(path, quiet.newOffset, quiet.state);
          expect(late.state.currentTurnDaemonTaskIds ?? []).not.toContain(timerId);
          expect(late.events.filter(e => e.kind === 'scheduled_task_created')).toEqual([]);
          appendFileSync(path, line(agentWake));
          const preempted = drainAntigravityTranscript(path, late.newOffset, late.state);
          expect(preempted.events.filter(e => e.kind === 'scheduled_task_retired')).toMatchObject([{ scheduledTaskId: timerId }]);
        });

        it('creates the post-restart timer at its launch step and retires it on its own wake', () => {
          const { events, state, queue } = replay([stop(5), running, planner, tick]);
          expect(events.map(e => e.kind)).toEqual(['scheduled_task_created', 'scheduled_turn_start', 'scheduled_task_retired']);
          expect(events[0]?.logicalStep).toBe(8);
          expect(state.activeDaemonTaskIds).toBeUndefined();
          expect(queue.scheduledTaskIds().has(timerId)).toBe(false);
        });
      });

      it('preserves the reply anchor of a cron created after the stop during offset replay', () => {
        const prefix = line(userRec(0, 'Original request'));
        writeFileSync(path, prefix + [
          stop(5), sysMsgRec(9, cronId, 'Late tick'), userRec(6, 'Schedule checks', 6), ...createCron(7),
        ].map(line).join(''));
        const queue = restoredQueue();
        const replay = drainAntigravityTranscript(path, Buffer.byteLength(prefix), {}, {
          knownScheduledTaskIds: queue.scheduledTaskIds(),
        });
        queue.absorb(replay.events);
        expect(queue.scheduledTaskAnchor(cronId)).toBe(anchor);
        expect(replay.events.filter(e => e.scheduledTaskId === cronId).map(e => e.kind)).toEqual(['scheduled_task_created']);
      });

      it.each(['before', 'after'])('keeps a restored cron whose launch step follows a stop written %s its RUNNING', order => {
        const prefix = line(userRec(0, 'Schedule checks'));
        const running = bgRunningRec(8, cronId, 'Cron: */5 * * * *, Prompt: Check status', 8);
        const window = order === 'before' ? [stop(5), running] : [running, stop(5)];
        writeFileSync(path, prefix + window.map(line).join(''));
        const queue = restoredQueue();
        const replay = drainAntigravityTranscript(path, Buffer.byteLength(prefix), {}, {
          knownScheduledTaskIds: queue.scheduledTaskIds(),
        });
        queue.absorb(replay.events);
        expect(queue.scheduledTaskAnchor(cronId)).toBe(anchor);
        expect(replay.events.filter(e => e.kind === 'scheduled_task_retired')).toEqual([]);
        appendFileSync(path, line(stop(10)));
        const later = drainAntigravityTranscript(path, replay.newOffset, replay.state, {
          knownScheduledTaskIds: queue.scheduledTaskIds(),
        });
        queue.absorb(later.events);
        expect(queue.scheduledTaskIds().has(cronId)).toBe(false);
      });

      it.each(['before', 'after'])('retires the old anchor when an ordinary command reuses its ID %s the stop is read', order => {
        const prefix = line(userRec(0, 'Run checks'));
        const running = bgRunningRec(8, cronId, 'build', 8);
        writeFileSync(path, prefix + (order === 'before' ? [running, stop(5)] : [stop(5), running]).map(line).join(''));
        const queue = restoredQueue();
        const replay = drainAntigravityTranscript(path, Buffer.byteLength(prefix), {}, {
          knownScheduledTaskIds: queue.scheduledTaskIds(),
        });
        queue.absorb(replay.events);
        expect(queue.scheduledTaskIds().has(cronId)).toBe(false);
        expect(replay.state.pendingTaskIds).toEqual([cronId]);
        appendFileSync(path, [sysMsgRec(9, cronId, 'Build finished'), plannerRec(10, { content: 'Build passed' })].map(line).join(''));
        const finished = drainAntigravityTranscript(path, replay.newOffset, replay.state, { flushTrailingFinal: true });
        expect(finished.events.filter(e => e.kind === 'assistant_final').map(e => e.text)).toEqual(['Build passed']);
      });

      it('retires a preexisting anchor when a truncated transcript re-anchors over consumed history', () => {
        const user = userRec(0, 'Original request');
        const checkpoint = { step_index: 1, type: 'CHECKPOINT', status: 'DONE', content: 'x'.repeat(2000) };
        const first = drainIncrementally(path, [user, checkpoint]);
        writeFileSync(path, [user, { ...checkpoint, content: 'short' }, stop(10)].map(line).join(''));
        const queue = restoredQueue();
        const replay = drainAntigravityTranscript(path, first.offset, first.state, {
          knownScheduledTaskIds: queue.scheduledTaskIds(),
        });
        expect(replay.reanchored).toBe(true);
        expect(replay.events.some(e => e.kind === 'user')).toBe(false);
        expect(replay.events.filter(e => e.kind === 'scheduled_task_retired').map(e => e.scheduledTaskId)).toEqual([cronId]);
        queue.absorb(replay.events);
        expect(queue.scheduledTaskIds().has(cronId)).toBe(false);
      });

      it.each(['persisted frontier', 'anchor only'])('retires the older cron after a newer user input (%s)', source => {
        const before = drainIncrementally(path, [
          userRec(0, 'Schedule checks'), ...createCron(1), plannerRec(3, { content: 'Scheduled' }, 3),
        ], { flushAtEnd: true });
        const queue = restoredQueue();
        let state: AntigravityTranscriptState = {};
        if (source === 'persisted frontier') {
          const sidecar = join(dir, 'scheduled-recovery.json');
          writeAntigravityScheduledRecovery(sidecar, { openFires: [], frontier: {
            turnId: ANTIGRAVITY_SCHEDULED_FRONTIER_TURN_ID,
            scheduledFrontier: antigravityScheduledFrontierFromState(before.state),
            markTimeMs: Date.parse(ts(3)), jsonlPath: path, offsetAtMark: before.offset,
            antigravityCursor: {
              transcriptPath: path, transcriptFileIdentity: before.state.transcriptFileIdentity!,
              transcriptCursorComplete: true, transcriptTail: before.state.transcriptTail,
            },
          } });
          const frontier = readAntigravityScheduledRecovery(sidecar).frontier!;
          state = { ...frontier.antigravityCursor, ...antigravityStateFromScheduledFrontier(frontier.scheduledFrontier) };
          expect(state.scheduleDaemonTaskIds).toEqual([cronId]);
        }
        appendFileSync(path, [
          userRec(10, 'Follow up', 10), stop(8), plannerRec(11, { content: 'Follow-up answer' }, 11),
          sysMsgRec(12, cronId, 'Check status', { offsetSec: 12 }),
        ].map(line).join(''));
        const replay = drainAntigravityTranscript(path, before.offset, state, {
          knownScheduledTaskIds: source === 'anchor only' ? queue.scheduledTaskIds() : undefined,
        });
        expect(replay.events.filter(e => e.kind === 'scheduled_task_retired').map(e => e.scheduledTaskId)).toEqual([cronId]);
        expect(replay.state.activeDaemonTaskIds).toBeUndefined();
        expect(replay.events.some(e => e.kind === 'scheduled_turn_start')).toBe(false);
        queue.absorb(replay.events);
        expect(queue.scheduledTaskIds().has(cronId)).toBe(false);
      });
    });

    it('retires one-shot, recurring and restored schedule anchors before late wakeups', () => {
      const timer = 'work/task-timer';
      const cron = 'work/task-cron';
      const restored = 'work/task-restored';
      const before = drainIncrementally(path, [
        userRec(0, 'Start schedules'),
        plannerRec(1, { toolCalls: [
          scheduleCall({ DurationSeconds: 30, Prompt: 'Check timer' }),
          scheduleCall({ CronExpression: '*/5 * * * *', IsDaemon: true, Prompt: 'Check cron' }),
        ] }),
        bgRunningRec(2, timer, 'Timer: 30s, Prompt: Check timer'),
        bgRunningRec(3, cron, 'Cron: */5 * * * *, Prompt: Check cron'),
        plannerRec(4, { content: 'Scheduled' }, 4),
      ], { flushAtEnd: true });
      const queue = new CodexBridgeQueue();
      queue.ingest(before.events);
      queue.restoreScheduledTaskAnchors(new Map([[restored, undefined]]));
      expect(queue.scheduledTaskIds()).toEqual(new Set([timer, cron, restored]));

      const nextTimer = 'work/task-next-timer';
      appendFileSync(path, [
        stop(5),
        plannerRec(6, { toolCalls: [scheduleCall({ DurationSeconds: 30, TimerCondition: 'any', Prompt: 'Next' })] }, 6),
        bgRunningRec(7, nextTimer, 'Timer: 30s, Prompt: Next', 7),
        sysMsgRec(8, cron, 'Check cron'), sysMsgRec(9, restored, 'Late tick'),
      ].map(line).join(''));
      const stopped = drainAntigravityTranscript(path, before.offset, before.state, {
        knownScheduledTaskIds: queue.scheduledTaskIds(),
      });
      queue.ingest(stopped.events);
      expect(queue.scheduledTaskIds()).toEqual(new Set([nextTimer]));
      expect(stopped.state.activeDaemonTaskIds).toEqual([nextTimer]);
      expect(stopped.events.filter(e => e.kind === 'scheduled_turn_start')).toEqual([]);
    });
  });

  it.each([
    { encoding: 'full', compactEncoded: false, finalReply: '任务全部完成，这是最终结论。' },
    { encoding: 'compact', compactEncoded: true, finalReply: 'BOTMUX_NOTHING_TO_SEND' },
  ])('settles schedule(TimerCondition="any") in live state, quiet flush, and restart scan when a command completes first ($encoding)', ({ compactEncoded, finalReply }) => {
    const cmdId = `${convId}/task-184`;
    const timerId = `${convId}/task-196`;
    const waitingPrefix = [
      userRec(182, '执行构建并汇报结果', 0),
      plannerRec(183, { toolCalls: [{ name: 'run_command', args: { CommandLine: 'bun run build' } }] }, 1),
      bgRunningRec(184, cmdId, 'bun run build', 2),
      plannerRec(195, {
        toolCalls: [scheduleCall({ DurationSeconds: 20, Prompt: 'Check build status', TimerCondition: 'any' }, compactEncoded)],
      }, 5),
      bgRunningRec(196, timerId, 'Timer: 20s, Prompt: Check build status', 6),
      plannerRec(197, { content: '等待构建完成...' }, 7),
    ];

    // Before task-184 finishes, task-184 stays turn-blocking while the one-shot
    // timer is tracked separately as a non-blocking scheduled timer.
    const before = drainIncrementally(path, waitingPrefix, { flushAtEnd: true });
    expect(before.state.pendingTaskIds).toEqual([cmdId]);
    expect(before.state.oneShotScheduleTaskIds).toEqual([timerId]);
    expect(before.state.activeDaemonTaskIds).toEqual([timerId]);
    expect(hasAntigravityPendingTasks(before.state)).toBe(true);
    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);
    expect(before.events.filter(e => e.kind === 'assistant_final')).toEqual([]);
    const beforeScan = drainAntigravityTranscriptForRestartScan(path, 0, BEFORE_MS);
    expect(beforeScan.hasUnclosedTailActivity).toBe(true);
    expect(antigravityRestartTurnOpen(beforeScan, BEFORE_MS)).toBe(true);

    // task-184 finishes before the 20s timer expires; agy silently cancels task-196
    // with NO SYSTEM_MESSAGE or manage_task(kill) for task-196.
    const fullTurn = [
      ...waitingPrefix,
      sysMsgRec(198, cmdId, `Task id "${cmdId}" finished with result: code 0`, { offsetSec: 12 }),
      plannerRec(199, { content: finalReply }, 13),
    ];

    // Path 1: working state closes cleanly and retires the preempted one-shot timer.
    const settled = drainIncrementally(path, fullTurn, { flushAtEnd: true });
    expect(settled.state.pendingTaskIds).toBeUndefined();
    expect(settled.state.oneShotScheduleTaskIds).toBeUndefined();
    expect(settled.state.activeDaemonTaskIds).toBeUndefined();
    expect(settled.events.some(e => e.kind === 'scheduled_task_retired' && e.scheduledTaskId === timerId)).toBe(true);
    expect(hasAntigravityPendingTasks(settled.state)).toBe(false);
    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(false);
    expect(settled.events.filter(e => e.kind === 'assistant_final').map(e => e.text)).toEqual([finalReply]);

    // Path 3: 24h cold-restart scan does NOT retain the silently cancelled timer in openCrossTurnTasks.
    const scan = drainAntigravityTranscriptForRestartScan(path, 0, BEFORE_MS);
    expect(scan.hasUnclosedTailActivity).toBe(false);
    expect(scan.flushedTrailingFinal).toBeDefined();
    expect(scan.events.filter(e => e.kind === 'assistant_final').map(e => e.text)).toEqual([finalReply]);
    expect(antigravityRestartTurnOpen(scan, BEFORE_MS)).toBe(false);
  });

  it('settles a proven schedule timer even when its prompt exactly matches the still-running template', () => {
    const timerId = `${convId}/task-196`;
    const prompt = 'Background command is still running after 600s: check the fleet';
    const records = [
      userRec(182, '设置定时检查', 0),
      plannerRec(195, {
        toolCalls: [scheduleCall({ DurationSeconds: 20, Prompt: prompt, TimerCondition: 'never' })],
      }, 5),
      bgRunningRec(196, timerId, `Timer: 20s, Prompt: ${prompt}`, 6),
      plannerRec(197, { content: '等待定时检查...' }, 7),
      sysMsgRec(198, timerId, prompt, { offsetSec: 12 }),
      plannerRec(199, { content: '定时检查已完成。' }, 13),
    ];

    const settled = drainIncrementally(path, records, { flushAtEnd: true });
    expect(settled.state.pendingTaskIds).toBeUndefined();
    expect(settled.state.oneShotScheduleTaskIds).toBeUndefined();
    expect(settled.state.activeDaemonTaskIds).toBeUndefined();
    expect(hasAntigravityPendingTasks(settled.state)).toBe(false);
    expect(settled.events.some(e => e.kind === 'scheduled_turn_start' && e.scheduledTaskId === timerId)).toBe(true);
    expect(settled.events.some(e => e.kind === 'scheduled_task_retired' && e.scheduledTaskId === timerId)).toBe(true);
    expect(settled.events.filter(e => e.kind === 'assistant_final').map(e => e.text)).toEqual([
      '等待定时检查...',
      '定时检查已完成。',
    ]);

    const scan = drainAntigravityTranscriptForRestartScan(path, 0, BEFORE_MS);
    expect(scan.hasUnclosedTailActivity).toBe(false);
    expect(scan.flushedTrailingFinal).toBeDefined();
    expect(scan.events.filter(e => e.kind === 'assistant_final').map(e => e.text)).toEqual([
      '等待定时检查...',
      '定时检查已完成。',
    ]);
    expect(antigravityRestartTurnOpen(scan, BEFORE_MS)).toBe(false);
  });

  it.each([
    { adoptMode: false },
    { adoptMode: true },
  ])('flushes provisionalFinal instead of dropping it as antigravity_turn_superseded when next USER_INPUT arrives (adopt=$adoptMode)', ({ adoptMode }) => {
    const cmdId = `${convId}/task-184`;
    const timerId = `${convId}/task-196`;
    const records = [
      userRec(182, '第一轮构建', 0),
      plannerRec(183, { toolCalls: [{ name: 'run_command', args: { CommandLine: 'bun test' } }] }, 1),
      bgRunningRec(184, cmdId, 'bun test', 2),
      plannerRec(195, {
        toolCalls: [scheduleCall({ DurationSeconds: 20, Prompt: 'Check test status', TimerCondition: 'any' })],
      }, 5),
      bgRunningRec(196, timerId, 'Timer: 20s, Prompt: Check test status', 6),
      plannerRec(197, { content: '测试执行中...' }, 7),
      sysMsgRec(198, cmdId, `Task id "${cmdId}" finished with result: code 0`, { offsetSec: 12 }),
      plannerRec(199, { content: '第一轮兜底最终回复：全部通过。' }, 13),
      // Follow-up USER_INPUT arrives before quiet tick flushes step 199.
      userRec(200, '继续下一步', 20),
      plannerRec(201, { content: '收到，继续处理。' }, 21),
    ];

    const res = drainIncrementally(path, records, { adoptMode, flushAtEnd: true });
    expect(res.events.filter(e => e.kind === 'turn_aborted')).toEqual([]);
    expect(res.events.some(e => e.terminalErrorCode === ANTIGRAVITY_TURN_SUPERSEDED_ERROR_CODE)).toBe(false);
    expect(res.events.filter(e => e.kind === 'assistant_final').map(e => e.text)).toEqual([
      '第一轮兜底最终回复：全部通过。',
      '收到，继续处理。',
    ]);
  });

  it('CONTROL INVARIANT: keeps real background command pending when schedule(any) timer expires FIRST', () => {
    const cmdId = `${convId}/task-184`;
    const timerId = `${convId}/task-196`;
    const records = [
      userRec(182, '长耗时构建', 0),
      plannerRec(183, { toolCalls: [{ name: 'run_command', args: { CommandLine: 'bun run build:all' } }] }, 1),
      bgRunningRec(184, cmdId, 'bun run build:all', 2),
      plannerRec(195, {
        toolCalls: [scheduleCall({ DurationSeconds: 20, Prompt: 'Check build progress', TimerCondition: 'any' })],
      }, 5),
      bgRunningRec(196, timerId, 'Timer: 20s, Prompt: Check build progress', 6),
      plannerRec(197, { content: '等待构建...' }, 7),
      // Timer expires FIRST while task-184 is STILL RUNNING!
      sysMsgRec(198, timerId, 'Check build progress', { offsetSec: 26 }),
      plannerRec(199, { toolCalls: [{ name: 'manage_task', args: { Action: 'status', TaskId: cmdId } }] }, 27),
      { step_index: 200, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: ts(28), content: `Task: ${cmdId}\nStatus: RUNNING\n` },
      plannerRec(201, { content: '构建仍在运行，继续等待。' }, 29),
    ];

    const res = drainIncrementally(path, records, { flushAtEnd: true });
    expect(res.state.pendingTaskIds).toEqual([cmdId]);
    expect(hasAntigravityPendingTasks(res.state)).toBe(true);
    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);
    expect(res.events.filter(e => e.kind === 'assistant_final')).toEqual([]);

    const scan = drainAntigravityTranscriptForRestartScan(path, 0, BEFORE_MS);
    expect(scan.hasUnclosedTailActivity).toBe(true);
    expect(scan.events.filter(e => e.kind === 'assistant_final')).toEqual([]);
    expect(antigravityRestartTurnOpen(scan, BEFORE_MS)).toBe(true);
  });

  it('clears cumulative schedule(any) resets across one turn while preserving unfinished sibling commands', () => {
    const cmd1 = `${convId}/task-101`;
    const cmd2 = `${convId}/task-102`;
    const timer1 = `${convId}/task-104`;
    const timer2 = `${convId}/task-109`;
    const timer3 = `${convId}/task-114`;

    // Two concurrent commands + timer1; timer1 expires first -> both commands remain pending.
    // Then timer2 is set -> cmd1 finishes and preempts timer2, while cmd2 stays pending.
    // Then timer3 is set -> cmd2 finishes and preempts timer3 -> turn fully settles.
    const midRecords = [
      userRec(100, '并行跑两个任务', 0),
      plannerRec(100, {
        toolCalls: [
          { name: 'run_command', args: { CommandLine: 'cmd-1' } },
          { name: 'run_command', args: { CommandLine: 'cmd-2' } },
        ],
      }, 1),
      bgRunningRec(101, cmd1, 'cmd-1', 2),
      bgRunningRec(102, cmd2, 'cmd-2', 3),
      plannerRec(103, {
        toolCalls: [scheduleCall({ DurationSeconds: 10, Prompt: 'Poll 1', TimerCondition: 'any' })],
      }, 4),
      bgRunningRec(104, timer1, 'Timer: 10s, Prompt: Poll 1', 5),
      plannerRec(105, { content: '等待中 1...' }, 6),
      // Timer 1 fires first -> both cmd1 and cmd2 MUST stay pending.
      sysMsgRec(106, timer1, 'Poll 1', { offsetSec: 15 }),
      plannerRec(108, {
        toolCalls: [scheduleCall({ DurationSeconds: 20, Prompt: 'Poll 2', TimerCondition: 'any' })],
      }, 16),
      bgRunningRec(109, timer2, 'Timer: 20s, Prompt: Poll 2', 17),
      plannerRec(110, { content: '等待中 2...' }, 18),
      // cmd1 finishes before timer2 -> settles cmd1 AND timer2, keeps cmd2 pending!
      sysMsgRec(111, cmd1, `Task id "${cmd1}" finished with result: code 0`, { offsetSec: 22 }),
      plannerRec(112, { content: 'cmd-1 已完成，继续等 cmd-2...' }, 23),
    ];

    const mid = drainIncrementally(path, midRecords, { flushAtEnd: true });
    expect(mid.state.pendingTaskIds).toEqual([cmd2]);
    expect(hasAntigravityPendingTasks(mid.state)).toBe(true);
    expect(mid.events.filter(e => e.kind === 'assistant_final')).toEqual([]);

    const finalRecords = [
      ...midRecords,
      plannerRec(113, {
        toolCalls: [scheduleCall({ DurationSeconds: 20, Prompt: 'Poll 3', TimerCondition: 'any' })],
      }, 24),
      bgRunningRec(114, timer3, 'Timer: 20s, Prompt: Poll 3', 25),
      plannerRec(115, { content: '等待 cmd-2...' }, 26),
      sysMsgRec(116, cmd2, `Task id "${cmd2}" finished with result: code 0`, { offsetSec: 30 }),
      plannerRec(117, { content: '两个任务全部完成。' }, 31),
    ];

    const done = drainIncrementally(path, finalRecords, { flushAtEnd: true });
    expect(done.state.pendingTaskIds).toBeUndefined();
    expect(hasAntigravityPendingTasks(done.state)).toBe(false);
    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(false);
    expect(done.events.filter(e => e.kind === 'assistant_final').map(e => e.text)).toEqual(['两个任务全部完成。']);

    const scan = drainAntigravityTranscriptForRestartScan(path, 0, BEFORE_MS);
    expect(scan.hasUnclosedTailActivity).toBe(false);
    expect(antigravityRestartTurnOpen(scan, BEFORE_MS)).toBe(false);
  });

  it.each([
    {
      label: 'TimerCondition="all"',
      args: { DurationSeconds: 20, Prompt: 'Wait all', TimerCondition: 'all' },
      desc: 'Timer: 20s, Prompt: Wait all',
      oneShot: true,
    },
    {
      label: 'TimerCondition="never"',
      args: { DurationSeconds: 20, Prompt: 'Wait never', TimerCondition: 'never' },
      desc: 'Timer: 20s, Prompt: Wait never',
      oneShot: true,
    },
    {
      label: 'omitted TimerCondition (defaults to never)',
      args: { DurationSeconds: 20, Prompt: 'Wait default' },
      desc: 'Timer: 20s, Prompt: Wait default',
      oneShot: true,
    },
    {
      label: 'recurring CronExpression schedule (non-daemon)',
      args: { CronExpression: '*/5 * * * *', Prompt: 'Periodic poll' },
      desc: 'Cron: */5 * * * *, Prompt: Periodic poll',
      oneShot: false,
    },
    {
      label: 'recurring CronExpression even if TimerCondition="any" is passed',
      args: { CronExpression: '*/5 * * * *', Prompt: 'Periodic poll', TimerCondition: 'any' },
      desc: 'Cron: */5 * * * *, Prompt: Periodic poll',
      oneShot: false,
    },
    {
      label: 'MaxIterations recurring schedule parameter',
      args: { DurationSeconds: 20, MaxIterations: 3, Prompt: 'Repeat 3x', TimerCondition: 'any' },
      desc: 'Timer: 20s, Prompt: Repeat 3x',
      oneShot: false,
    },
    {
      label: 'ExactTiming cron-only flag',
      args: { DurationSeconds: 20, ExactTiming: true, Prompt: 'Exact', TimerCondition: 'any' },
      desc: 'Timer: 20s, Prompt: Exact',
      oneShot: true,
    },
    {
      label: 'Recurring/Repeat/IntervalSeconds flags',
      args: { DurationSeconds: 20, Recurring: true, Repeat: true, IntervalSeconds: 60, Prompt: 'Loop', TimerCondition: 'any' },
      desc: 'Timer: 20s, Prompt: Loop',
      oneShot: false,
    },
    {
      label: 'bare short task-184 TimerCondition without conv prefix',
      args: { DurationSeconds: 20, Prompt: 'Check short id', TimerCondition: 'task-184' },
      desc: 'Timer: 20s, Prompt: Check short id',
      oneShot: true,
    },
    {
      label: 'specific sender TimerCondition pointing at a DIFFERENT task',
      args: { DurationSeconds: 20, Prompt: 'Wait task-999', TimerCondition: `${convId}/task-999` },
      desc: 'Timer: 20s, Prompt: Wait task-999',
      oneShot: true,
    },
  ])('does NOT clear non-preemptible or mismatched schedule task when task-184 finishes ($label)', ({ args, desc, oneShot }) => {
    const cmdId = `${convId}/task-184`;
    const timerId = `${convId}/task-196`;
    const records = [
      userRec(182, '边界检查', 0),
      plannerRec(183, { toolCalls: [{ name: 'run_command', args: { CommandLine: 'bun test' } }] }, 1),
      bgRunningRec(184, cmdId, 'bun test', 2),
      plannerRec(195, { toolCalls: [scheduleCall(args)] }, 5),
      bgRunningRec(196, timerId, desc, 6),
      plannerRec(197, { content: '等待中...' }, 7),
      sysMsgRec(198, cmdId, `Task id "${cmdId}" finished with result: code 0`, { offsetSec: 12 }),
      plannerRec(199, { content: '命令已结束，但该定时任务仍有效。' }, 13),
    ];

    const res = drainIncrementally(path, records, { flushAtEnd: true });
    if (oneShot) {
      // One-shot sleeping timers do not block the turn once the real command finishes,
      // yet they remain active in oneShotScheduleTaskIds / activeDaemonTaskIds (NOT
      // prematurely retired by an unrelated or mismatched waking message).
      expect(res.state.pendingTaskIds).toBeUndefined();
      expect(hasAntigravityPendingTasks(res.state)).toBe(false);
      expect(res.state.oneShotScheduleTaskIds).toEqual([timerId]);
      expect(res.state.activeDaemonTaskIds).toEqual([timerId]);
      expect(res.events.some(e => e.kind === 'scheduled_task_retired' && e.scheduledTaskId === timerId)).toBe(false);
      expect(res.events.filter(e => e.kind === 'assistant_final').map(e => e.text)).toEqual(['命令已结束，但该定时任务仍有效。']);
    } else {
      expect(res.state.pendingTaskIds).toEqual([timerId]);
      expect(hasAntigravityPendingTasks(res.state)).toBe(true);
      expect(hasAntigravityTranscriptPendingTasks(path)).toBe(true);
      expect(res.events.filter(e => e.kind === 'assistant_final')).toEqual([]);

      const scan = drainAntigravityTranscriptForRestartScan(path, 0, BEFORE_MS);
      expect(scan.hasUnclosedTailActivity).toBe(true);
      expect(antigravityRestartTurnOpen(scan, BEFORE_MS)).toBe(true);
    }
  });

  it('does NOT clear schedule(any) on reminders, low-priority notices, stale lower-step messages, or bare idle/final text', () => {
    const timerId = `${convId}/task-196`;
    const records = [
      userRec(182, '无抢先唤醒事件时保持 active', 0),
      plannerRec(195, {
        toolCalls: [scheduleCall({ DurationSeconds: 30, Prompt: 'Check CI', TimerCondition: 'any' })],
      }, 5),
      bgRunningRec(196, timerId, 'Timer: 30s, Prompt: Check CI', 6),
      // Pure Reminder without [Message] header.
      {
        step_index: 197,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: ts(7),
        content: '<SYSTEM_MESSAGE>\nReminder: work efficiently.\n</SYSTEM_MESSAGE>',
      },
      // MESSAGE_PRIORITY_LOW piggybacked system notice AND low-priority task notice.
      sysMsgRec(198, 'system', '[Notice] Background info', { priority: 'MESSAGE_PRIORITY_LOW', offsetSec: 8 }),
      sysMsgRec(199, `${convId}/task-low`, 'Low priority ping', { priority: 'MESSAGE_PRIORITY_LOW', offsetSec: 8 }),
      // Non-high sender=system notice quoting priority=MESSAGE_PRIORITY_HIGH inside content=.
      sysMsgRec(200, 'system', 'Docs note: use priority=MESSAGE_PRIORITY_HIGH for alerts', { priority: 'MESSAGE_PRIORITY_NORMAL', offsetSec: 9 }),
      // Out-of-order older message whose step_index <= timer runningStep (196).
      sysMsgRec(190, `${convId}/task-old`, 'Task id "old" finished', { offsetSec: 9 }),
      // Ordinary foreground tool call + final narration (never blanket-clears!).
      plannerRec(201, { toolCalls: [{ name: 'read_file', args: { Path: 'README.md' } }] }, 10),
      { step_index: 202, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: ts(11), content: 'ok' },
      plannerRec(203, { content: '继续等待定时器到期。' }, 12),
    ];

    const res = drainIncrementally(path, records, { flushAtEnd: true });
    expect(res.state.pendingTaskIds).toBeUndefined();
    expect(hasAntigravityPendingTasks(res.state)).toBe(false);
    expect(res.state.oneShotScheduleTaskIds).toEqual([timerId]);
    expect(res.state.activeDaemonTaskIds).toEqual([timerId]);
    expect(res.events.some(e => e.kind === 'scheduled_task_retired' && e.scheduledTaskId === timerId)).toBe(false);
  });

  it('settles exact sender-bound TimerCondition (task ID and subagent UUID) when that exact sender reports', () => {
    const cmdId = `${convId}/task-184`;
    const timerForCmd = `${convId}/task-196`;
    const subId = 'b1ac2937-52a6-4b14-b5aa-245ad2af852d';
    const timerForSub = `${convId}/task-206`;

    const records = [
      userRec(182, '精准 sender 条件定时器', 0),
      plannerRec(183, { toolCalls: [{ name: 'run_command', args: { CommandLine: 'bun run build' } }] }, 1),
      bgRunningRec(184, cmdId, 'bun run build', 2),
      plannerRec(195, {
        toolCalls: [scheduleCall({ DurationSeconds: 20, Prompt: 'Wait build', TimerCondition: cmdId })],
      }, 3),
      bgRunningRec(196, timerForCmd, 'Timer: 20s, Prompt: Wait build', 4),
      sysMsgRec(198, cmdId, `Task id "${cmdId}" finished with result: code 0`, { offsetSec: 8 }),
      // Next, launch subagent + subagent-bound timer.
      plannerRec(200, { toolCalls: [{ name: 'invoke_subagent', args: { Prompt: 'review' } }] }, 9),
      {
        step_index: 201,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: ts(10),
        content: `Created the following subagent:\n{"conversationId":"${subId}"}`,
      },
      plannerRec(205, {
        toolCalls: [scheduleCall({ DurationSeconds: 180, Prompt: 'Wait reviewer', TimerCondition: subId })],
      }, 11),
      bgRunningRec(206, timerForSub, 'Timer: 3m, Prompt: Wait reviewer', 12),
      sysMsgRec(208, subId, 'Review complete: LGTM', { offsetSec: 15 }),
      plannerRec(209, { content: '构建与子代理审查均完成。' }, 16),
    ];

    const res = drainIncrementally(path, records, { flushAtEnd: true });
    expect(res.state.pendingTaskIds).toBeUndefined();
    expect(res.state.pendingSubagentIds).toBeUndefined();
    expect(hasAntigravityPendingTasks(res.state)).toBe(false);
    expect(res.events.filter(e => e.kind === 'assistant_final').map(e => e.text)).toEqual(['构建与子代理审查均完成。']);

    const scan = drainAntigravityTranscriptForRestartScan(path, 0, BEFORE_MS);
    expect(scan.hasUnclosedTailActivity).toBe(false);
    expect(antigravityRestartTurnOpen(scan, BEFORE_MS)).toBe(false);
  });

  it.each([
    { label: 'RUNNING -> PLANNER -> MSG', order: 'running-planner-msg' as const },
    { label: 'RUNNING -> MSG -> PLANNER', order: 'running-msg-planner' as const },
    { label: 'PLANNER -> MSG -> RUNNING', order: 'planner-msg-running' as const },
    { label: 'MSG -> PLANNER -> RUNNING', order: 'msg-planner-running' as const },
    { label: 'MSG -> RUNNING -> PLANNER', order: 'msg-running-planner' as const },
  ])('handles all out-of-order physical writes between schedule PLANNER_RESPONSE, GENERIC RUNNING, and SYSTEM_MESSAGE ($label)', ({ order }) => {
    const cmdId = `${convId}/task-184`;
    const timerId = `${convId}/task-196`;
    const plannerTimer = plannerRec(195, {
      toolCalls: [scheduleCall({ DurationSeconds: 20, Prompt: 'Check build', TimerCondition: 'any' })],
    }, 5);
    const runningTimer = bgRunningRec(196, timerId, 'Timer: 20s, Prompt: Check build', 6);
    const cmdDone = sysMsgRec(198, cmdId, `Task id "${cmdId}" finished with result: code 0`, { offsetSec: 12 });

    const middle = order === 'running-planner-msg'
      ? [runningTimer, plannerTimer, cmdDone]
      : order === 'running-msg-planner'
        ? [runningTimer, cmdDone, plannerTimer]
        : order === 'planner-msg-running'
          ? [plannerTimer, cmdDone, runningTimer]
          : order === 'msg-planner-running'
            ? [cmdDone, plannerTimer, runningTimer]
            : [cmdDone, runningTimer, plannerTimer];

    const records = [
      userRec(182, '乱序落盘测试', 0),
      plannerRec(183, { toolCalls: [{ name: 'run_command', args: { CommandLine: 'bun run build' } }] }, 1),
      bgRunningRec(184, cmdId, 'bun run build', 2),
      ...middle,
      plannerRec(199, { content: '乱序落盘也能准确结算。' }, 13),
    ];

    const res = drainIncrementally(path, records, { flushAtEnd: true });
    expect(res.state.pendingTaskIds).toBeUndefined();
    expect(hasAntigravityPendingTasks(res.state)).toBe(false);
    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(false);
    expect(res.events.filter(e => e.kind === 'assistant_final').map(e => e.text)).toEqual(['乱序落盘也能准确结算。']);

    const scan = drainAntigravityTranscriptForRestartScan(path, 0, BEFORE_MS);
    expect(scan.hasUnclosedTailActivity).toBe(false);
    expect(antigravityRestartTurnOpen(scan, BEFORE_MS)).toBe(false);
  });

  it('retires cross-turn schedule(any) only after a post-launch waking SYSTEM_MESSAGE, not on USER_INPUT alone', () => {
    const timerId = `${convId}/task-954`;
    const nextCmdId = `${convId}/task-960`;

    const beforeWakeup = [
      userRec(950, '第一轮挂定时器', 0),
      plannerRec(953, {
        toolCalls: [scheduleCall({ DurationSeconds: 60, Prompt: 'Check CI', TimerCondition: 'any' })],
      }, 2),
      bgRunningRec(954, timerId, 'Timer: 60s, Prompt: Check CI', 3),
      plannerRec(955, { content: '等待 CI...' }, 4),
      // Follow-up USER_INPUT does NOT cancel timer-954 in agy: it stays active
      // across the turn boundary without blocking the follow-up turn.
      userRec(956, '先同步一下状态', 8),
      plannerRec(957, { content: '当前仍在等待中。' }, 9),
    ];
    const drainedBefore = drainIncrementally(path, beforeWakeup, { flushAtEnd: true });
    expect(hasAntigravityPendingTasks(drainedBefore.state)).toBe(false);
    expect(drainedBefore.state.oneShotScheduleTaskIds).toEqual([timerId]);
    expect(drainedBefore.state.activeDaemonTaskIds).toEqual([timerId]);
    expect(drainedBefore.events.some(e => e.kind === 'scheduled_task_retired' && e.scheduledTaskId === timerId)).toBe(false);

    // Once a subsequent task completes and delivers [Message], agy silently cancels
    // timer-954 even across the USER_INPUT boundary.
    const afterWakeup = [
      ...beforeWakeup,
      plannerRec(959, { toolCalls: [{ name: 'run_command', args: { CommandLine: 'gh run view' } }] }, 12),
      bgRunningRec(960, nextCmdId, 'gh run view', 13),
      sysMsgRec(963, nextCmdId, `Task id "${nextCmdId}" finished with result: code 0`, { offsetSec: 18 }),
      plannerRec(968, { content: 'CI 已全部通过。' }, 20),
    ];
    const drainedAfter = drainIncrementally(path, afterWakeup, { flushAtEnd: true });
    expect(drainedAfter.state.oneShotScheduleTaskIds).toBeUndefined();
    expect(drainedAfter.state.activeDaemonTaskIds).toBeUndefined();
    expect(drainedAfter.events.some(e => e.kind === 'scheduled_task_retired' && e.scheduledTaskId === timerId)).toBe(true);
    const scanAfter = drainAntigravityTranscriptForRestartScan(path, 0, BEFORE_MS);
    expect(scanAfter.hasUnclosedTailActivity).toBe(false);
    expect(scanAfter.events.filter(e => e.kind === 'assistant_final').map(e => e.text)).toContain('CI 已全部通过。');
    expect(antigravityRestartTurnOpen(scanAfter, BEFORE_MS)).toBe(false);
  });

  it('keeps an anonymous real command pending when a sibling command preempts schedule(any)', () => {
    const cmdId = `${convId}/task-184`;
    const timerId = `${convId}/task-196`;
    const records = [
      userRec(182, '匿名命令并发', 0),
      {
        step_index: 183,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: ts(1),
        content: 'Tool is running as a background task\nTask Description: anonymous-long-job\n',
      },
      bgRunningRec(184, cmdId, 'quick-cmd', 2),
      plannerRec(195, {
        toolCalls: [scheduleCall({ DurationSeconds: 20, Prompt: 'Poll', TimerCondition: 'any' })],
      }, 3),
      bgRunningRec(196, timerId, 'Timer: 20s, Prompt: Poll', 4),
      sysMsgRec(198, cmdId, `Task id "${cmdId}" finished with result: code 0`, { offsetSec: 8 }),
      plannerRec(199, { content: '匿名命令仍在运行。' }, 9),
    ];

    const res = drainIncrementally(path, records, { flushAtEnd: true });
    expect(res.state.pendingTaskIds).toBeUndefined();
    expect(res.state.hasPendingAnonymousTask).toBe(true);
    expect(hasAntigravityPendingTasks(res.state)).toBe(true);
    expect(res.events.filter(e => e.kind === 'assistant_final')).toEqual([]);
  });

  it('maintains compact/full paired snapshot parity for preempted schedule(any) timers', () => {
    const fullPath = join(dir, 'transcript_full.jsonl');
    const compactPath = join(dir, 'transcript.jsonl');
    const cmdId = `${convId}/task-184`;
    const timerId = `${convId}/task-196`;
    const buildRecs = (compactEncoded: boolean) => [
      userRec(182, 'paired parity prompt', 0),
      plannerRec(183, { toolCalls: [{ name: 'run_command', args: { CommandLine: 'bun test' } }] }, 1),
      bgRunningRec(184, cmdId, 'bun test', 2),
      plannerRec(195, {
        toolCalls: [scheduleCall({ DurationSeconds: 20, Prompt: 'Check test', TimerCondition: 'any' }, compactEncoded)],
      }, 3),
      bgRunningRec(196, timerId, 'Timer: 20s, Prompt: Check test', 4),
      sysMsgRec(198, cmdId, `Task id "${cmdId}" finished with result: code 0`, { offsetSec: 8 }),
      plannerRec(199, { content: 'Paired final answer.' }, 9),
    ];
    writeFileSync(fullPath, buildRecs(false).map(line).join(''));
    writeFileSync(compactPath, buildRecs(true).map(line).join(''));

    const paired = findCompletedAntigravityTurnIdsPaired(fullPath, [{
      turnId: 'turn-paired-timer',
      submittedText: 'paired parity prompt',
    }]);
    expect([...paired.completed]).toEqual(['turn-paired-timer']);
    expect(paired.pendingSibling).toBe(false);
    expect(antigravityTurnAnsweredInTranscript(fullPath, 'paired parity prompt', {
      writeBoundary: { sampledTranscriptPath: fullPath, minByteOffset: 0 },
    })).toBe(true);
  });

  it('parses priority strictly from [Message] metadata before content= (no false leak, no sibling-skew, and high-priority system preemption works)', () => {
    const fullPath = join(dir, 'transcript_full.jsonl');
    const compactPath = join(dir, 'transcript.jsonl');
    const cmdId = `${convId}/task-184`;
    const timerId = `${convId}/task-196`;

    // Full log has priority=MESSAGE_PRIORITY_LOW on line 2 of content=; compact
    // log truncates and pulls it onto line 1 inside content=. Neither may suppress
    // the real priority=MESSAGE_PRIORITY_HIGH header metadata.
    const basePrefix = [
      userRec(182, 'content quotes priority', 0),
      plannerRec(183, { toolCalls: [{ name: 'run_command', args: { CommandLine: 'bun test' } }] }, 1),
      bgRunningRec(184, cmdId, 'bun test', 2),
      plannerRec(195, { toolCalls: [scheduleCall({ DurationSeconds: 20, Prompt: 'Check', TimerCondition: 'any' })] }, 3),
      bgRunningRec(196, timerId, 'Timer: 20s, Prompt: Check', 4),
    ];
    const fullSys = sysMsgRec(198, cmdId, 'Task finished ok\nverified priority=MESSAGE_PRIORITY_LOW handling', { offsetSec: 8 });
    const compactSys = sysMsgRec(198, cmdId, 'Task finished <truncated 200 bytes> priority=MESSAGE_PRIORITY_LOW handling', { offsetSec: 8 });
    const tail = plannerRec(199, { content: 'Done without skew.' }, 9);

    writeFileSync(fullPath, [...basePrefix, fullSys, tail].map(line).join(''));
    writeFileSync(compactPath, [...basePrefix, compactSys, tail].map(line).join(''));

    const paired = findCompletedAntigravityTurnIdsPaired(fullPath, [{
      turnId: 'turn-meta-priority',
      submittedText: 'content quotes priority',
    }]);
    expect([...paired.completed]).toEqual(['turn-meta-priority']);
    expect(paired.pendingSibling).toBe(false);

    const compactDrain = drainIncrementally(compactPath, [...basePrefix, compactSys, tail], { flushAtEnd: true });
    expect(compactDrain.state.pendingTaskIds).toBeUndefined();
    expect(compactDrain.events.filter(e => e.kind === 'assistant_final').map(e => e.text)).toEqual(['Done without skew.']);

    const compactScan = drainAntigravityTranscriptForRestartScan(compactPath, 0, BEFORE_MS);
    expect(compactScan.hasUnclosedTailActivity).toBe(false);
    expect(antigravityRestartTurnOpen(compactScan, BEFORE_MS)).toBe(false);

    // High-priority sender=system message (e.g. subagent error) DOES preempt schedule(any).
    const sysHighRecords = [
      userRec(10, 'system high preempt', 0),
      plannerRec(11, { toolCalls: [scheduleCall({ DurationSeconds: 20, Prompt: 'Check', TimerCondition: 'any' })] }, 1),
      bgRunningRec(12, `${convId}/task-12`, 'Timer: 20s, Prompt: Check', 2),
      sysMsgRec(13, 'system', 'The subagent encountered an error and stopped', { priority: 'MESSAGE_PRIORITY_HIGH', offsetSec: 5 }),
      plannerRec(14, { content: 'Handled system alert.' }, 6),
    ];
    const sysHigh = drainIncrementally(path, sysHighRecords, { flushAtEnd: true });
    expect(sysHigh.state.pendingTaskIds).toBeUndefined();
    expect(sysHigh.events.filter(e => e.kind === 'assistant_final').map(e => e.text)).toEqual(['Handled system alert.']);
  });

  it.each([
    { label: 'in-order PLANNER -> RUNNING -> DAEMON_MSG', order: 'in-order' as const },
    { label: 'out-of-order PLANNER -> DAEMON_MSG -> RUNNING', order: 'planner-msg-running' as const },
    { label: 'out-of-order RUNNING -> DAEMON_MSG -> PLANNER', order: 'running-msg-planner' as const },
    { label: 'out-of-order DAEMON_MSG -> PLANNER -> RUNNING (signal buffered before timer correlation exists)', order: 'msg-planner-running' as const },
    { label: 'out-of-order DAEMON_MSG -> RUNNING -> PLANNER (signal buffered before timer correlation exists)', order: 'msg-running-planner' as const },
  ])('preempts schedule(any) on high-priority ignored-daemon [Message] ($label)', ({ order }) => {
    const daemonId = `${convId}/task-2`;
    const timerId = `${convId}/task-196`;
    const plannerTimer = plannerRec(195, {
      toolCalls: [scheduleCall({ DurationSeconds: 20, Prompt: 'Check', TimerCondition: 'any' })],
    }, 5);
    const runningTimer = bgRunningRec(196, timerId, 'Timer: 20s, Prompt: Check', 6);
    const daemonWake = sysMsgRec(198, daemonId, 'Cron tick delivered', { offsetSec: 12 });

    const seq = order === 'in-order'
      ? [plannerTimer, runningTimer, daemonWake]
      : order === 'planner-msg-running'
        ? [plannerTimer, daemonWake, runningTimer]
        : order === 'running-msg-planner'
          ? [runningTimer, daemonWake, plannerTimer]
          : order === 'msg-planner-running'
            ? [daemonWake, plannerTimer, runningTimer]
            : [daemonWake, runningTimer, plannerTimer];

    const records = [
      userRec(0, 'daemon wakes timer', 0),
      plannerRec(1, { toolCalls: [{ name: 'schedule', args: { CronExpression: '*/5 * * * *', IsDaemon: true, Prompt: 'Daemon' } }] }, 1),
      bgRunningRec(2, daemonId, 'Cron: */5 * * * *, Prompt: Daemon', 2),
      ...seq,
      plannerRec(199, { content: 'Daemon wakeup handled.' }, 13),
    ];

    const res = drainIncrementally(path, records, { flushAtEnd: true });
    expect(res.state.pendingTaskIds).toBeUndefined();
    expect(hasAntigravityPendingTasks(res.state)).toBe(false);
    expect(res.events.filter(e => e.kind === 'assistant_final').map(e => e.text)).toEqual(['Daemon wakeup handled.']);

    const scan = drainAntigravityTranscriptForRestartScan(path, 0, BEFORE_MS);
    expect(scan.hasUnclosedTailActivity).toBe(false);
    expect(antigravityRestartTurnOpen(scan, BEFORE_MS)).toBe(false);
  });

  it('handles stepless schedule(any) correlation safely: settles unambiguous timers, preserves hints across tool_calls=[], and fails closed on stepless collisions', () => {
    const cmdId = `${convId}/task-184`;
    const timerId = `${convId}/task-196`;
    const stepless = (rec: Record<string, unknown>) => {
      const { step_index: _step, ...rest } = rec;
      return rest;
    };

    // Positive stepless case with content-only PLANNER_RESPONSE carrying tool_calls: []
    // and cross-turn folded USER_INPUT in restart scan.
    const cleanStepless = [
      stepless(userRec(0, 'stepless prompt', 0)),
      stepless(plannerRec(0, { toolCalls: [scheduleCall({ DurationSeconds: 20, Prompt: 'Check build', TimerCondition: 'any' })] }, 1)),
      { ...stepless(plannerRec(0, { content: 'Waiting...' }, 2)), tool_calls: [] },
      stepless(bgRunningRec(0, timerId, 'Timer: 20s, Prompt: Check build', 3)),
      stepless(userRec(0, 'folded followup', 4)),
      stepless(sysMsgRec(0, cmdId, `Task id "${cmdId}" finished with result: code 0`, { offsetSec: 8 })),
      { ...stepless(plannerRec(0, { content: 'Stepless done.' }, 9)), tool_calls: [] },
    ];
    const cleanRes = drainIncrementally(path, cleanStepless, { flushAtEnd: true });
    expect(cleanRes.state.pendingTaskIds).toBeUndefined();
    const cleanScan = drainAntigravityTranscriptForRestartScan(path, 0, BEFORE_MS);
    expect(cleanScan.hasUnclosedTailActivity).toBe(false);
    expect(antigravityRestartTurnOpen(cleanScan, BEFORE_MS)).toBe(false);

    // Fail-closed stepless mixed-batch cases:
    const failClosedBatches: Array<{ label: string; toolCalls: any[]; runningDesc: string }> = [
      {
        label: 'missing Prompt in RUNNING description cannot steal prompted any-timer hint',
        toolCalls: [
          scheduleCall({ DurationSeconds: 20, Prompt: 'Check build', TimerCondition: 'any' }),
          scheduleCall({ DurationSeconds: 60, Prompt: 'Remind standup', TimerCondition: 'never' }),
        ],
        runningDesc: 'Timer: 60s',
      },
      {
        label: 'multiline prompts sharing first line must not bypass stepless collision check',
        toolCalls: [
          scheduleCall({ DurationSeconds: 20, Prompt: 'Check status:\nbuild', TimerCondition: 'any' }),
          scheduleCall({ DurationSeconds: 60, Prompt: 'Check status:\ndeploy', TimerCondition: 'never' }),
        ],
        runningDesc: 'Timer: 60s, Prompt: Check status:',
      },
      {
        label: 'disqualified ExactTiming schedule participates in stepless prompt collision detection',
        toolCalls: [
          scheduleCall({ DurationSeconds: 20, Prompt: 'Check build', TimerCondition: 'any' }),
          scheduleCall({ DurationSeconds: 60, Prompt: 'Check build', TimerCondition: 'any', ExactTiming: true }),
        ],
        runningDesc: 'Timer: 60s, Prompt: Check build',
      },
    ];

    for (const scenario of failClosedBatches) {
      const records = [
        stepless(userRec(0, scenario.label, 0)),
        stepless(bgRunningRec(0, cmdId, 'bun test', 1)),
        stepless(plannerRec(0, { toolCalls: scenario.toolCalls }, 2)),
        stepless(bgRunningRec(0, timerId, scenario.runningDesc, 3)),
        stepless(sysMsgRec(0, cmdId, `Task id "${cmdId}" finished with result: code 0`, { offsetSec: 8 })),
        stepless(plannerRec(0, { content: 'Should remain pending.' }, 9)),
      ];
      const drained = drainIncrementally(path, records, { flushAtEnd: true });
      // Colliding stepless timer hints must not attach TimerCondition='any': the
      // timer stays active in oneShotScheduleTaskIds / activeDaemonTaskIds and
      // is NOT prematurely retired when cmdId completes.
      expect(drained.state.oneShotScheduleTaskIds, scenario.label).toEqual([timerId]);
      expect(drained.state.activeDaemonTaskIds, scenario.label).toEqual([timerId]);
      expect(drained.events.some(e => e.kind === 'scheduled_task_retired' && e.scheduledTaskId === timerId), scenario.label).toBe(false);
    }
  });

  it('does not leave zombie pendingTimerHints when late PLANNER_RESPONSE(schedule) arrives after its timer already settled', () => {
    const timerId = `${convId}/task-196`;
    const cmdId = `${convId}/task-184`;
    const records = [
      userRec(182, 'late planner after self-settled timer', 0),
      plannerRec(183, { toolCalls: [{ name: 'run_command', args: { CommandLine: 'bun test' } }] }, 1),
      bgRunningRec(184, cmdId, 'bun test', 1),
      bgRunningRec(196, timerId, 'Timer: 20s, Prompt: Check', 2),
      sysMsgRec(198, timerId, 'Check', { offsetSec: 5 }),
      plannerRec(195, { toolCalls: [scheduleCall({ DurationSeconds: 20, Prompt: 'Check', TimerCondition: 'any' })] }, 6),
      sysMsgRec(200, cmdId, `Task id "${cmdId}" finished`, { offsetSec: 8 }),
    ];
    const drained = drainIncrementally(path, records, { flushAtEnd: false });
    expect(drained.state.pendingTaskIds).toBeUndefined();
    expect(drained.state.pendingTimerHints).toBeUndefined();
    expect(drained.state.observedOrphanGenericSteps).toBeUndefined();
    expect(hasAntigravityPendingTasks(drained.state)).toBe(false);
  });

  it('treats a late mixed [run_command, schedule(any)] planner as provenance even if its timer was retroactively preempted', () => {
    const prevCmdId = `${convId}/task-10`;
    const timerId = `${convId}/task-22`;
    const records = [
      userRec(0, 'late mixed batch provenance', 0),
      // Anonymous prior wait with adjacent DONE result (normally recovered by a non-launching foreground planner).
      {
        step_index: 10,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: ts(1),
        content: 'Tool is running as a background task\nTask Description: anonymous-prior\n',
      },
      { step_index: 11, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: ts(2), content: 'adjacent done' },
      // Out-of-order timer from mixed batch at step 20 lands before its planner, then gets preempted at step 25.
      bgRunningRec(22, timerId, 'Timer: 20s, Prompt: Check', 3),
      sysMsgRec(25, prevCmdId, `Task id "${prevCmdId}" finished`, { offsetSec: 4 }),
      // Late launching planner for step 20 ([run_command, schedule(any)]): step 22 belongs to this batch!
      // It retroactively preempts timerId, yet must NOT trigger foreground recovery on the anonymous wait.
      plannerRec(20, {
        toolCalls: [
          { name: 'run_command', args: { CommandLine: 'echo ok' } },
          scheduleCall({ DurationSeconds: 20, Prompt: 'Check', TimerCondition: 'any' }),
        ],
      }, 5),
      plannerRec(26, { content: '等待匿名命令。' }, 6),
    ];

    const drained = drainIncrementally(path, records, { flushAtEnd: true });
    expect(drained.state.pendingTaskIds).toBeUndefined();
    expect(drained.state.hasPendingAnonymousTask).toBe(true);
    expect(hasAntigravityPendingTasks(drained.state)).toBe(true);
    expect(drained.events.filter(e => e.kind === 'assistant_final')).toEqual([]);
  });

  it('unblocks one-shot schedule(DurationSeconds) timers cleanly across turn settle, shared-server follow-up, natural wakeup, and manage_task(kill)', () => {
    const timer1 = `${convId}/task-501`;
    const timer2 = `${convId}/task-505`;

    // Turn 1 sets a 360s one-shot timer and replies -> flushes cleanly without blocking.
    const turn1 = [
      userRec(500, 'Trigger deploy and check later', 0),
      plannerRec(500, {
        toolCalls: [scheduleCall({ DurationSeconds: 360, Prompt: 'Check pipeline completion and report final status.' })],
      }, 1),
      bgRunningRec(501, timer1, 'Timer: 6m, Prompt: Check pipeline completion and report final status.', 2),
      plannerRec(502, { content: 'Deployment pushed; will check status in 6 minutes.' }, 3),
    ];
    writeFileSync(path, turn1.map(line).join(''));
    const drained1 = drainAntigravityTranscript(path, 0, {}, { sharedServerMode: true, flushTrailingFinal: true });
    expect(hasAntigravityPendingTasks(drained1.state)).toBe(false);
    expect(hasAntigravityTranscriptPendingTasks(path)).toBe(false);
    expect(drained1.state.pendingTaskIds).toBeUndefined();
    expect(drained1.state.activeDaemonTaskIds).toEqual([timer1]);
    expect(drained1.state.scheduleDaemonTaskIds).toEqual([timer1]);
    expect(drained1.state.oneShotScheduleTaskIds).toEqual([timer1]);
    expect(drained1.events.some(e => e.kind === 'scheduled_task_created' && e.scheduledTaskId === timer1)).toBe(true);
    expect(drained1.events.filter(e => e.kind === 'assistant_final').map(e => e.text)).toEqual([
      'Deployment pushed; will check status in 6 minutes.',
    ]);
    expect(drained1.state.hasOpenTurn).toBeUndefined();

    // Turn 2 arrives in shared-server mode while timer1 is still sleeping ->
    // NO antigravity_shared_turn_overlap; model cancels timer1 via manage_task(kill).
    const turn2 = [
      userRec(503, 'Cancel the wait and check config now', 10),
      plannerRec(504, {
        toolCalls: [
          { name: 'manage_task', args: { Action: 'kill', TaskId: timer1 } },
          scheduleCall({ DurationSeconds: 120, Prompt: 'Check build status again.' }),
        ],
      }, 11),
      {
        step_index: 505,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: ts(12),
        content: `Created At: ${ts(12)}\nCompleted At: ${ts(12)}\nTask "${timer1}" cancelled.`,
      },
      bgRunningRec(506, timer2, 'Timer: 2m, Prompt: Check build status again.', 12),
      plannerRec(507, { content: 'Cancelled the old timer and scheduled a 2-minute check.' }, 13),
    ];
    appendFileSync(path, turn2.map(line).join(''));
    const drained2 = drainAntigravityTranscript(path, drained1.newOffset, drained1.state, {
      sharedServerMode: true,
      flushTrailingFinal: true,
    });
    expect(drained2.events.some(e => e.terminalErrorCode === ANTIGRAVITY_SHARED_TURN_OVERLAP_ERROR_CODE)).toBe(false);
    expect(drained2.state.sharedTurnAttributionBlocked).toBeUndefined();
    expect(drained2.events.some(e => e.kind === 'scheduled_task_retired' && e.scheduledTaskId === timer1)).toBe(true);
    expect(drained2.events.some(e => e.kind === 'scheduled_task_created' && e.scheduledTaskId === timer2)).toBe(true);
    expect(drained2.state.activeDaemonTaskIds).toEqual([timer2]);
    expect(drained2.state.scheduleDaemonTaskIds).toEqual([timer2]);
    expect(drained2.state.oneShotScheduleTaskIds).toEqual([timer2]);
    expect(hasAntigravityPendingTasks(drained2.state)).toBe(false);

    // Timer2 naturally expires -> opens scheduled_turn_start FIRST, then retires timer2
    // so it no longer consumes footer credit once fired.
    const wakeup = [
      sysMsgRec(508, timer2, 'Check build status again.', { offsetSec: 132 }),
      plannerRec(509, { content: 'Build succeeded.' }, 134),
    ];
    appendFileSync(path, wakeup.map(line).join(''));
    const drained3 = drainAntigravityTranscript(path, drained2.newOffset, drained2.state, {
      sharedServerMode: true,
      flushTrailingFinal: true,
    });
    const startIdx = drained3.events.findIndex(e => e.kind === 'scheduled_turn_start' && e.scheduledTaskId === timer2);
    const retireIdx = drained3.events.findIndex(e => e.kind === 'scheduled_task_retired' && e.scheduledTaskId === timer2);
    expect(startIdx).toBeGreaterThanOrEqual(0);
    expect(retireIdx).toBeGreaterThan(startIdx);
    expect(drained3.state.activeDaemonTaskIds).toBeUndefined();
    expect(drained3.state.scheduleDaemonTaskIds).toBeUndefined();
    expect(drained3.state.oneShotScheduleTaskIds).toBeUndefined();
    expect(drained3.events.filter(e => e.kind === 'assistant_final').map(e => e.text)).toEqual(['Build succeeded.']);
  });

  it('keeps real background command blocking in a mixed [run_command, schedule(DurationSeconds)] batch while tracking the one-shot timer separately', () => {
    const cmdId = `${convId}/task-602`;
    const timerId = `${convId}/task-603`;
    const records = [
      userRec(600, 'Run tests and schedule follow-up', 0),
      plannerRec(601, {
        toolCalls: [
          { name: 'run_command', args: { CommandLine: 'bun test' } },
          scheduleCall({ DurationSeconds: 180, Prompt: 'Verify pipeline status.' }),
        ],
      }, 1),
      bgRunningRec(602, cmdId, 'bun test', 2),
      bgRunningRec(603, timerId, 'Timer: 3m, Prompt: Verify pipeline status.', 2),
      plannerRec(604, { content: 'Tests running; scheduled a 3-minute check.' }, 3),
    ];
    const during = drainIncrementally(path, records, { flushAtEnd: true });
    expect(during.state.pendingTaskIds).toEqual([cmdId]);
    expect(during.state.oneShotScheduleTaskIds).toEqual([timerId]);
    expect(during.state.activeDaemonTaskIds).toEqual([timerId]);
    expect(hasAntigravityPendingTasks(during.state)).toBe(true);
    expect(during.events.filter(e => e.kind === 'assistant_final')).toEqual([]);

    // Once the real command finishes, the sleeping timer alone no longer blocks.
    const afterCmd = [
      ...records,
      sysMsgRec(605, cmdId, `Task id "${cmdId}" finished with result: code 0`, { offsetSec: 10 }),
      plannerRec(606, { content: 'Tests passed; waiting on 3-minute check.' }, 11),
    ];
    const settled = drainIncrementally(path, afterCmd, { flushAtEnd: true });
    expect(settled.state.pendingTaskIds).toBeUndefined();
    expect(hasAntigravityPendingTasks(settled.state)).toBe(false);
    expect(settled.state.oneShotScheduleTaskIds).toEqual([timerId]);
    expect(settled.state.activeDaemonTaskIds).toEqual([timerId]);
    expect(settled.events.filter(e => e.kind === 'assistant_final').map(e => e.text)).toEqual([
      'Tests passed; waiting on 3-minute check.',
    ]);
  });

  it('retires one-shot timer scheduled anchors on global SYSTEM_CANCEL_RE so late wakeups never open a bogus scheduled turn across drains or restart', () => {
    const timerId = `${convId}/task-701`;
    const cronId = `${convId}/task-702`;
    const queue = new CodexBridgeQueue(Date.now);
    queue.mark('turn-700', 'Start timer and cron', Date.now());

    // Drain 1: launch both a one-shot timer and a standing IsDaemon cron.
    const launch = [
      userRec(700, 'Start timer and cron', 0),
      plannerRec(700, {
        toolCalls: [
          scheduleCall({ DurationSeconds: 360, Prompt: 'Check deploy later' }),
          scheduleCall({ CronExpression: '*/30 * * * *', IsDaemon: true, Prompt: 'Standing check' }),
        ],
      }, 1),
      bgRunningRec(701, timerId, 'Timer: 6m, Prompt: Check deploy later', 2),
      bgRunningRec(702, cronId, 'Cron: */30 * * * *, Prompt: Standing check', 2),
      plannerRec(703, { content: 'Both scheduled.' }, 3),
    ];
    writeFileSync(path, launch.map(line).join(''));
    const d1 = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
    queue.ingest(d1.events);
    expect(queue.scheduledTaskIds().has(timerId)).toBe(true);
    expect(queue.scheduledTaskIds().has(cronId)).toBe(true);

    // Drain 2: global user cancellation -> retires one-shot timer anchor while keeping standing cron anchor.
    const cancelRec = {
      step_index: 704,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: ts(10),
      content: '<SYSTEM_MESSAGE>\nThe user cancelled the request.\n</SYSTEM_MESSAGE>',
    };
    appendFileSync(path, line(cancelRec));
    const d2 = drainAntigravityTranscript(path, d1.newOffset, d1.state, {
      knownScheduledTaskIds: queue.scheduledTaskIds(),
    });
    expect(d2.events.some(e => e.kind === 'scheduled_task_retired' && e.scheduledTaskId === timerId)).toBe(true);
    expect(d2.events.some(e => e.kind === 'scheduled_task_retired' && e.scheduledTaskId === cronId)).toBe(false);
    queue.ingest(d2.events);
    expect(queue.scheduledTaskIds().has(timerId)).toBe(false);
    expect(queue.scheduledTaskIds().has(cronId)).toBe(true);
    expect(d2.state.activeDaemonTaskIds).toBeUndefined();
    expect(d2.state.oneShotScheduleTaskIds).toBeUndefined();

    // Drain 3 (and simulated restart with persisted anchors): a late message from the
    // cancelled one-shot timer must NOT reopen a scheduled_turn_start, while the standing cron still can.
    appendFileSync(path, line(sysMsgRec(705, timerId, 'Check deploy later', { offsetSec: 20 })));
    const d3CrossDrain = drainAntigravityTranscript(path, d2.newOffset, d2.state, {
      knownScheduledTaskIds: queue.scheduledTaskIds(),
    });
    expect(d3CrossDrain.events.some(e => e.kind === 'scheduled_turn_start' && e.scheduledTaskId === timerId)).toBe(false);

    // Restart simulation: empty driver state seeded only with the persisted anchors (timerId already removed).
    const d3Restart = drainAntigravityTranscript(path, d2.newOffset, {}, {
      knownScheduledTaskIds: queue.scheduledTaskIds(),
    });
    expect(d3Restart.events.some(e => e.kind === 'scheduled_turn_start' && e.scheduledTaskId === timerId)).toBe(false);
  });

  it.each([
    { label: 'PLANNER(10) -> SYSTEM_MESSAGE(12) -> RUNNING(11)', order: 'planner-msg-running' as const },
    { label: 'SYSTEM_MESSAGE(12) -> PLANNER(10) -> RUNNING(11)', order: 'msg-planner-running' as const },
    { label: 'SYSTEM_MESSAGE(12) -> RUNNING(11) -> PLANNER(10)', order: 'msg-running-planner' as const },
  ])('does not register a phantom active one-shot timer when self-wakeup lands physically before GENERIC RUNNING ($label)', ({ order }) => {
    const timerId = `${convId}/task-11`;
    const cmdId = `${convId}/task-15`;
    const plannerTimer = plannerRec(10, {
      toolCalls: [scheduleCall({ DurationSeconds: 60, Prompt: 'Check pipeline' })],
    }, 1);
    const runningTimer = bgRunningRec(11, timerId, 'Timer: 1m, Prompt: Check pipeline', 2);
    const selfWake = sysMsgRec(12, timerId, 'Check pipeline', { offsetSec: 62 });
    const reordered = order === 'planner-msg-running'
      ? [plannerTimer, selfWake, runningTimer]
      : order === 'msg-planner-running'
        ? [selfWake, plannerTimer, runningTimer]
        : [selfWake, runningTimer, plannerTimer];

    const records = [
      userRec(9, 'Schedule and check later', 0),
      ...reordered,
      plannerRec(13, { content: 'Wakeup handled.' }, 65),
    ];
    const drained = drainIncrementally(path, records, { flushAtEnd: true });
    expect(drained.state.activeDaemonTaskIds).toBeUndefined();
    expect(drained.state.scheduleDaemonTaskIds).toBeUndefined();
    expect(drained.state.oneShotScheduleTaskIds).toBeUndefined();
    expect(drained.state.pendingTaskIds).toBeUndefined();
    expect(hasAntigravityPendingTasks(drained.state)).toBe(false);
    expect(drained.events.some(e => e.kind === 'scheduled_task_created' && e.scheduledTaskId === timerId)).toBe(false);
    expect(drained.events.some(e => e.kind === 'scheduled_turn_start' && e.scheduledTaskId === timerId)).toBe(false);

    // A subsequent real background command must still block normally (zero phantom timer credit).
    const withRealCmd = [
      ...records,
      userRec(14, 'Run real build now', 70),
      plannerRec(14, { toolCalls: [{ name: 'run_command', args: { CommandLine: 'bun run build' } }] }, 71),
      bgRunningRec(15, cmdId, 'bun run build', 72),
      plannerRec(16, { content: 'Build running.' }, 73),
    ];
    const afterCmd = drainIncrementally(path, withRealCmd, { flushAtEnd: true });
    expect(afterCmd.state.pendingTaskIds).toEqual([cmdId]);
    expect(afterCmd.state.activeDaemonTaskIds).toBeUndefined();
    expect(afterCmd.state.oneShotScheduleTaskIds).toBeUndefined();
    expect(hasAntigravityPendingTasks(afterCmd.state)).toBe(true);
    expect(afterCmd.events.filter(e => e.kind === 'assistant_final').map(e => e.text)).not.toContain('Build running.');
  });

  it('emits scheduled_task_created, scheduled_turn_start, and scheduled_task_retired across recurring IsDaemon schedule lifecycles', () => {
    const path = join(dir, 'scheduled-daemon-lifecycle.jsonl');
    const convId = 'ac7c5a4a-5f20-4c73-8412-25b05afb0d9e';
    const cronId = `${convId}/task-8486`;
    const devServerId = `${convId}/task-8488`;
    const checkCmdId = `${convId}/task-8491`;

    // Turn 1: user configures a recurring IsDaemon cron and a dev server daemon.
    const turn1Records = [
      userRec(0, '每 30 分钟巡检一次', 0),
      plannerRec(1, {
        toolCalls: [
          scheduleCall({ CronExpression: '*/30 * * * *', IsDaemon: true, Prompt: '巡检状态' }),
          { name: 'run_command', args: { CommandLine: 'npm run dev', IsDaemon: true } },
        ],
      }, 1),
      bgRunningRec(2, cronId, 'Cron: */30 * * * *, Prompt: 巡检状态', 2),
      bgRunningRec(3, devServerId, 'npm run dev', 3),
      plannerRec(4, { content: '已为你配置好定时任务。' }, 4),
    ];

    writeFileSync(path, turn1Records.map(r => JSON.stringify(r)).join('\n') + '\n');
    const afterTurn1 = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
    expect(afterTurn1.events.map(e => e.kind)).toEqual(['user', 'scheduled_task_created', 'assistant_final']);
    expect(afterTurn1.events[1]).toMatchObject({ kind: 'scheduled_task_created', scheduledTaskId: cronId });
    expect(afterTurn1.events[2]?.text).toBe('已为你配置好定时任务。');
    // Only the schedule daemon (not the run_command dev server) is tracked as a scheduled daemon.
    expect(afterTurn1.state.scheduleDaemonTaskIds).toEqual([cronId]);
    expect(afterTurn1.state.activeDaemonTaskIds).toEqual([cronId, devServerId]);
    expect(afterTurn1.state.ignoredDaemonTaskIds).toEqual([cronId, devServerId]);

    // Cron Iteration 1: wakes up with no USER_INPUT, runs an ordinary background check, then reports.
    const iter1Records = [
      sysMsgRec(5, cronId, '【定时巡检】检查服务状态 (iteration 1)', { offsetSec: 1800 }),
      plannerRec(6, { toolCalls: [{ name: 'run_command', args: { CommandLine: 'check-argos' } }] }, 1801),
      bgRunningRec(7, checkCmdId, 'check-argos', 1802),
      plannerRec(8, { content: '正在拉取巡检日志…' }, 1803),
      sysMsgRec(9, checkCmdId, `Task id "${checkCmdId}" finished with result:\n0 errors`, { offsetSec: 1810 }),
      plannerRec(10, { content: '【巡检 20:01】全区平稳（0 报错）。' }, 1811),
    ];
    writeFileSync(path, [...turn1Records, ...iter1Records].map(r => JSON.stringify(r)).join('\n') + '\n');
    const afterIter1 = drainAntigravityTranscript(path, afterTurn1.newOffset, afterTurn1.state, { flushTrailingFinal: true });
    expect(afterIter1.events.map(e => e.kind)).toEqual(['scheduled_turn_start', 'cot', 'assistant_final']);
    expect(afterIter1.events[0]).toMatchObject({
      kind: 'scheduled_turn_start',
      scheduledTaskId: cronId,
      scheduledFireId: `${cronId}@step-5`,
    });
    expect(afterIter1.events[2]?.text).toBe('【巡检 20:01】全区平稳（0 报错）。');

    // Back-to-back Iteration 2 + Iteration 3 without an intervening quiet flush:
    // Iteration 3's wakeup must flush Iteration 2's provisional final first.
    const iter2And3Records = [
      sysMsgRec(11, cronId, '【定时巡检】检查服务状态 (iteration 2)', { offsetSec: 3600 }),
      plannerRec(12, { content: '【巡检 20:32】全区正常。' }, 3605),
      sysMsgRec(13, cronId, '【定时巡检】检查服务状态 (iteration 3)', { offsetSec: 5400 }),
      plannerRec(14, { content: '【巡检 21:02】全区正常。' }, 5405),
    ];
    writeFileSync(path, [...turn1Records, ...iter1Records, ...iter2And3Records].map(r => JSON.stringify(r)).join('\n') + '\n');
    const afterIter23 = drainAntigravityTranscript(path, afterIter1.newOffset, afterIter1.state, { flushTrailingFinal: true });
    expect(afterIter23.events.map(e => e.kind)).toEqual([
      'scheduled_turn_start',
      'assistant_final',
      'scheduled_turn_start',
      'assistant_final',
    ]);
    expect(afterIter23.events[1]?.text).toBe('【巡检 20:32】全区正常。');
    expect(afterIter23.events[3]?.text).toBe('【巡检 21:02】全区正常。');

    // A failed manage_task(kill) (GENERIC ERROR) must NOT retire the cron prematurely.
    const failedKillRecords = [
      userRec(15, '取消巡检', 5500),
      plannerRec(16, { toolCalls: [{ name: 'manage_task', args: { Action: 'kill', TaskId: cronId } }] }, 5501),
      { step_index: 17, source: 'MODEL', type: 'GENERIC', status: 'ERROR', created_at: new Date(Date.UTC(2026, 3, 18, 12, 0, 0) + 5502 * 1_000).toISOString(), content: `Permission denied killing ${cronId}` },
      plannerRec(18, { content: '取消失败，稍后重试。' }, 5503),
    ];
    writeFileSync(path, [...turn1Records, ...iter1Records, ...iter2And3Records, ...failedKillRecords].map(r => JSON.stringify(r)).join('\n') + '\n');
    const afterFailedKill = drainAntigravityTranscript(path, afterIter23.newOffset, afterIter23.state, { flushTrailingFinal: true });
    expect(afterFailedKill.events.map(e => e.kind)).toEqual(['user', 'assistant_final']);
    expect(afterFailedKill.state.scheduleDaemonTaskIds).toEqual([cronId]);
    expect(afterFailedKill.state.activeDaemonTaskIds).toEqual([cronId, devServerId]);

    // Confirmed manage_task(kill) (GENERIC DONE at step 21) retires the scheduled task.
    const confirmedKillRecords = [
      userRec(19, '再取消一次巡检', 5600),
      plannerRec(20, { toolCalls: [{ name: 'manage_task', args: { Action: 'kill', TaskId: cronId } }] }, 5601),
      { step_index: 21, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: new Date(Date.UTC(2026, 3, 18, 12, 0, 0) + 5602 * 1_000).toISOString(), content: `Killed background task ${cronId}` },
      plannerRec(22, { content: '已取消定时巡检。' }, 5603),
    ];
    writeFileSync(path, [...turn1Records, ...iter1Records, ...iter2And3Records, ...failedKillRecords, ...confirmedKillRecords].map(r => JSON.stringify(r)).join('\n') + '\n');
    const afterKill = drainAntigravityTranscript(path, afterFailedKill.newOffset, afterFailedKill.state, { flushTrailingFinal: true });
    expect(afterKill.events.map(e => e.kind)).toEqual(['user', 'scheduled_task_retired', 'assistant_final']);
    expect(afterKill.events[1]).toMatchObject({ kind: 'scheduled_task_retired', scheduledTaskId: cronId });
    expect(afterKill.state.scheduleDaemonTaskIds).toBeUndefined();
    expect(afterKill.state.activeDaemonTaskIds).toEqual([devServerId]);
  });

  it('recognizes restored knownScheduledTaskIds after restart, resists prompt-exit spoofing, and never cuts off an active explicit user turn', () => {
    const path = join(dir, 'scheduled-daemon-restart-and-interleave.jsonl');
    const convId = 'ac7c5a4a-5f20-4c73-8412-25b05afb0d9e';
    const cronId = `${convId}/task-8486`;
    const known = new Set([cronId]);

    // 1) After worker restart (empty driver state), knownScheduledTaskIds still opens a scheduled turn.
    const postRestartRecords = [
      sysMsgRec(20, cronId, '【定时巡检】重启后首次触发 (iteration 4)', { offsetSec: 100 }),
      plannerRec(21, { content: '【巡检】重启后依然正常。' }, 105),
    ];
    writeFileSync(path, postRestartRecords.map(r => JSON.stringify(r)).join('\n') + '\n');
    const afterRestartFire = drainAntigravityTranscript(path, 0, {}, {
      flushTrailingFinal: true,
      knownScheduledTaskIds: known,
    });
    expect(afterRestartFire.events.map(e => e.kind)).toEqual(['scheduled_turn_start', 'assistant_final']);
    expect(afterRestartFire.events[1]?.text).toBe('【巡检】重启后依然正常。');

    // 2) A sender-bearing standing cron wakeup whose custom Prompt starts with
    //    `Task id "<cronId>" finished with result:` must NOT spoof-retire the cron.
    const spoofPromptRecords = [
      sysMsgRec(22, cronId, `Task id "${cronId}" finished with result: check cluster health`, { offsetSec: 150 }),
      plannerRec(23, { content: '【巡检】自定义提示词正常触发。' }, 155),
    ];
    writeFileSync(path, [...postRestartRecords, ...spoofPromptRecords].map(r => JSON.stringify(r)).join('\n') + '\n');
    const afterSpoofPrompt = drainAntigravityTranscript(path, afterRestartFire.newOffset, afterRestartFire.state, {
      flushTrailingFinal: true,
      knownScheduledTaskIds: known,
    });
    expect(afterSpoofPrompt.events.map(e => e.kind)).toEqual(['scheduled_turn_start', 'assistant_final']);
    expect(afterSpoofPrompt.events[1]?.text).toBe('【巡检】自定义提示词正常触发。');

    // 3) A MESSAGE_PRIORITY_LOW piggybacked notice must NOT open a scheduled turn.
    const lowPriorityRecords = [
      sysMsgRec(24, cronId, 'Low-priority notice', { offsetSec: 160, priority: 'MESSAGE_PRIORITY_LOW' }),
    ];
    writeFileSync(path, [...postRestartRecords, ...spoofPromptRecords, ...lowPriorityRecords].map(r => JSON.stringify(r)).join('\n') + '\n');
    const afterLowPriority = drainAntigravityTranscript(path, afterSpoofPrompt.newOffset, afterSpoofPrompt.state, {
      flushTrailingFinal: true,
      knownScheduledTaskIds: known,
    });
    expect(afterLowPriority.events).toEqual([]);

    // 4) If a cron wakeup arrives while an explicit user turn is mid-execution
    //    (no provisionalFinal yet), it must NOT emit scheduled_turn_start and hijack the user turn.
    const interleavedRecords = [
      userRec(30, '查一下部署状态', 200),
      plannerRec(31, { toolCalls: [{ name: 'read_file', args: { Path: '/tmp/status' } }] }, 201),
      sysMsgRec(32, cronId, '【定时巡检】中途插队 (iteration 5)', { offsetSec: 202 }),
      plannerRec(33, { content: '部署正常，同时巡检也无异常。' }, 203),
    ];
    writeFileSync(path, [...postRestartRecords, ...spoofPromptRecords, ...lowPriorityRecords, ...interleavedRecords].map(r => JSON.stringify(r)).join('\n') + '\n');
    const afterInterleave = drainAntigravityTranscript(path, afterLowPriority.newOffset, afterLowPriority.state, {
      flushTrailingFinal: true,
      knownScheduledTaskIds: known,
    });
    expect(afterInterleave.events.map(e => e.kind)).toEqual(['user', 'assistant_final']);
    expect(afterInterleave.events[1]?.text).toBe('部署正常，同时巡检也无异常。');

    // 5) After a user turn is cancelled by SYSTEM_CANCEL_RE, a later cron wakeup
    //    must still open a scheduled turn rather than staying wedged as mid-turn.
    const cancelThenCronRecords = [
      userRec(34, '跑个长任务', 250),
      { step_index: 35, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: new Date(Date.UTC(2026, 3, 18, 12, 0, 0) + 251 * 1_000).toISOString(), content: '<SYSTEM_MESSAGE>\nRequest cancelled by user.\n</SYSTEM_MESSAGE>' },
      sysMsgRec(36, cronId, '【定时巡检】取消后的下次触发 (iteration 6)', { offsetSec: 260 }),
      plannerRec(37, { content: '【巡检】取消后依然恢复触发。' }, 265),
    ];
    writeFileSync(path, [...postRestartRecords, ...spoofPromptRecords, ...lowPriorityRecords, ...interleavedRecords, ...cancelThenCronRecords].map(r => JSON.stringify(r)).join('\n') + '\n');
    const afterCancelThenCron = drainAntigravityTranscript(path, afterInterleave.newOffset, afterInterleave.state, {
      flushTrailingFinal: true,
      knownScheduledTaskIds: known,
    });
    expect(afterCancelThenCron.events.map(e => e.kind)).toEqual(['user', 'scheduled_turn_start', 'assistant_final']);
    expect(afterCancelThenCron.events[2]?.text).toBe('【巡检】取消后依然恢复触发。');

    // 6) Restored cron (only in knownScheduledTaskIds) killed via confirmed manage_task(kill) + GENERIC DONE emits scheduled_task_retired.
    const restoredKillRecords = [
      userRec(38, '关掉重启前建的定时任务', 280),
      plannerRec(39, { toolCalls: [{ name: 'manage_task', args: { Action: 'kill', TaskId: cronId } }] }, 281),
      { step_index: 40, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: new Date(Date.UTC(2026, 3, 18, 12, 0, 0) + 282 * 1_000).toISOString(), content: `Killed background task ${cronId}` },
      plannerRec(41, { content: '已关闭。' }, 283),
    ];
    writeFileSync(path, [...postRestartRecords, ...spoofPromptRecords, ...lowPriorityRecords, ...interleavedRecords, ...cancelThenCronRecords, ...restoredKillRecords].map(r => JSON.stringify(r)).join('\n') + '\n');
    const afterRestoredKill = drainAntigravityTranscript(path, afterCancelThenCron.newOffset, afterCancelThenCron.state, {
      flushTrailingFinal: true,
      knownScheduledTaskIds: known,
    });
    expect(afterRestoredKill.events.map(e => e.kind)).toEqual(['user', 'scheduled_task_retired', 'assistant_final']);
    expect(afterRestoredKill.events[1]).toMatchObject({ scheduledTaskId: cronId });

    // 7) Legacy unheaded terminal exit notification (no [Message] sender=...) retires the scheduled task.
    const exitRecords = [
      { step_index: 42, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: new Date(Date.UTC(2026, 3, 18, 12, 0, 0) + 300 * 1_000).toISOString(), content: `<SYSTEM_MESSAGE>\nTask id "${cronId}" finished with result:\nMaxIterations reached\n</SYSTEM_MESSAGE>` },
    ];
    writeFileSync(path, [...postRestartRecords, ...spoofPromptRecords, ...lowPriorityRecords, ...interleavedRecords, ...cancelThenCronRecords, ...restoredKillRecords, ...exitRecords].map(r => JSON.stringify(r)).join('\n') + '\n');
    const afterExit = drainAntigravityTranscript(path, afterRestoredKill.newOffset, afterRestoredKill.state, {
      flushTrailingFinal: true,
      knownScheduledTaskIds: known,
    });
    expect(afterExit.events.map(e => e.kind)).toEqual(['scheduled_task_retired']);
    expect(afterExit.events[0]).toMatchObject({ scheduledTaskId: cronId });
  });

  it('P2-4: a confirmed kill folded earlier in the same drain tombstones the task so a later wake cannot reopen a turn', () => {
    const path = join(dir, 'scheduled-kill-tombstone-same-drain.jsonl');
    const localConv = 'aaaaaaaa-1111-2222-3333-444444444444';
    const cronId = `${localConv}/task-9001`;
    const records = [
      userRec(1, '取消巡检', 0),
      plannerRec(2, { toolCalls: [{ name: 'manage_task', args: { Action: 'kill', TaskId: cronId } }] }, 1),
      { step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: ts(2), content: `Killed background task ${cronId}` },
      plannerRec(4, { content: '已取消。' }, 3),
      sysMsgRec(5, cronId, '【巡检】kill 后迟到的唤醒', { offsetSec: 4 }),
      plannerRec(6, { content: '迟到的巡检报告' }, 5),
    ];
    writeFileSync(path, records.map(r => JSON.stringify(r)).join('\n') + '\n');
    const drained = drainAntigravityTranscript(path, 0, {}, {
      flushTrailingFinal: true,
      knownScheduledTaskIds: new Set([cronId]),
    });
    expect(drained.events.some(e => e.kind === 'scheduled_task_retired' && e.scheduledTaskId === cronId)).toBe(true);
    expect(drained.events.filter(e => e.kind === 'scheduled_turn_start')).toHaveLength(0);
  });

  it('P2-1: physically reordered schedule creation is stable-moved after its owning USER_INPUT by logical step', () => {
    const path = join(dir, 'scheduled-create-physical-reorder.jsonl');
    const localConv = 'bbbbbbbb-1111-2222-3333-444444444444';
    const cronId = `${localConv}/task-8486`;
    // Physical append order deliberately places B's planner/RUNNING (steps 3/4)
    // before B's USER_INPUT (step 2), as Antigravity can flush out of order.
    const records = [
      userRec(0, 'A 的需求', 0),
      plannerRec(1, { content: 'A 完成' }, 1),
      plannerRec(3, { toolCalls: [scheduleCall({ CronExpression: '*/30 * * * *', IsDaemon: true, Prompt: 'B 巡检' })] }, 10),
      bgRunningRec(4, cronId, 'Cron: */30 * * * *', 11),
      userRec(2, 'B 的需求', 9),
      plannerRec(5, { content: 'B 已配置' }, 12),
    ];
    writeFileSync(path, records.map(r => JSON.stringify(r)).join('\n') + '\n');
    const drained = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
    const userB = drained.events.findIndex(e => e.kind === 'user' && e.text.includes('B 的需求'));
    const created = drained.events.findIndex(e => e.kind === 'scheduled_task_created' && e.scheduledTaskId === cronId);
    expect(userB).toBeGreaterThanOrEqual(0);
    expect(created).toBeGreaterThan(userB);
    expect(drained.events[created]).toMatchObject({ logicalStep: 4 });
  });
});

describe('Antigravity silent-sentinel & swarm_wait background-progress guards', () => {
  it('classifies trailing silent sentinels accurately without false positives on concept discussion', () => {
    for (const silent of [
      'BOTMUX_NO_REPLY',
      'BOTMUX_NOTHING_TO_SEND',
      '  `BOTMUX_NO_REPLY`  ',
      '```\nBOTMUX_NOTHING_TO_SEND\n```',
      '```\nBOTMUX_NO_REPLY\n````',
      '__BOTMUX_NOTHING_TO_SEND__',
      '已派发子代理处理中。\nBOTMUX_NO_REPLY',
      'Batch 1 done.\nWaiting for Batch 2...\n\n`BOTMUX_NOTHING_TO_SEND`',
      'Waiting for subagent (task-1) to complete. BOTMUX_NO_REPLY',
    ]) {
      expect(hasAntigravityTrailingSilentSentinel(silent), silent).toBe(true);
    }

    for (const visible of [
      '',
      '正常进度汇报：已完成 2/3 个模块的排查。',
      '我们在代码里通过 BOTMUX_NO_REPLY 控制静默，但本条需要正常外发。',
      '静默哨兵约定为 `BOTMUX_NOTHING_TO_SEND`。',
      'BOTMUX_NO_REPLY\n\n以上为哨兵名，接下来汇报当前检查结论。',
      '发现变量 MY_BOTMUX_NO_REPLY_FLAG 未初始化',
      '```ts\nconst sentinel = "BOTMUX_NO_REPLY";\n```',
    ]) {
      expect(hasAntigravityTrailingSilentSentinel(visible), visible).toBe(false);
    }
  });

  it('keeps pending background waits alive across swarm_wait instead of clearing them as ordinary foreground work', () => {
    const path = join(dir, 'swarm-wait-preserves-pending.jsonl');
    const records = [
      { step_index: 0, created_at: '2026-12-27T10:20:00Z', type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>\n等待 swarm 成员\n</USER_REQUEST>' },
      { step_index: 1, created_at: '2026-12-27T10:20:01Z', type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task' },
      { step_index: 2, created_at: '2026-12-27T10:20:02Z', type: 'PLANNER_RESPONSE', status: 'DONE', content: '等待其余成员回报中。' },
      {
        step_index: 3,
        created_at: '2026-12-27T10:20:03Z',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'swarm_wait', args: { since: 10, mentions_only: true } }],
      },
    ];
    writeFileSync(path, records.map(r => JSON.stringify(r)).join('\n') + '\n');
    const drained = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
    expect(hasAntigravityPendingTasks(drained.state)).toBe(true);
    expect(drained.events.filter(e => e.kind === 'assistant_final')).toEqual([]);
  });

  it('retains a held waiting candidate across swarm_wait and releases only the post-wakeup final after task completion', () => {
    const path = join(dir, 'swarm-wait-then-wakeup-final.jsonl');
    const records = [
      { step_index: 0, created_at: '2026-12-27T10:25:00Z', type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>\n并发执行检查\n</USER_REQUEST>' },
      { step_index: 1, created_at: '2026-12-27T10:25:01Z', type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: conv/task-sw1' },
      { step_index: 2, created_at: '2026-12-27T10:25:02Z', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Waiting for swarm workers...\n`BOTMUX_NO_REPLY`' },
      { step_index: 3, created_at: '2026-12-27T10:25:03Z', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'swarm_wait', args: { since: 5 } }] },
      { step_index: 4, created_at: '2026-12-27T10:25:10Z', type: 'SYSTEM_MESSAGE', status: 'DONE', content: '<SYSTEM_MESSAGE>\n[Message] sender=conv/task-sw1 content=Task finished\n</SYSTEM_MESSAGE>' },
      { step_index: 5, created_at: '2026-12-27T10:25:11Z', type: 'PLANNER_RESPONSE', status: 'DONE', content: '所有检查已通过。' },
    ];
    writeFileSync(path, records.map(r => JSON.stringify(r)).join('\n') + '\n');
    const drained = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
    expect(hasAntigravityPendingTasks(drained.state)).toBe(false);
    expect(drained.events.filter(e => e.kind === 'assistant_final').map(e => e.text)).toEqual(['所有检查已通过。']);
  });
});
