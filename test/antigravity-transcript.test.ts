import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, writeFileSync, appendFileSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ANTIGRAVITY_TRUNCATED_REPLY_NOTICE,
  antigravityTurnAnsweredInTranscript,
  antigravityTurnFailedWithoutOutput,
  drainAntigravityTranscript,
  hasAntigravityPendingTasks,
  antigravityTranscriptPath,
  findCompletedAntigravityTurnIdsPaired,
  hasAntigravityTranscriptPendingTasks,
  mapAntigravityCompactOffsetToFull,
  mapAntigravityFullOffsetToCompact,
  readVerifiedTranscriptSnapshot,
  resolveAntigravityCandidateMinByteOffset,
  resolveAntigravityTranscriptPath,
  unwrapAntigravityUserInput,
  type AntigravityNoOutputTurnOptions,
  type AntigravityTranscriptState,
} from '../src/services/antigravity-transcript.js';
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
    // Only the user event is emitted; the final is held (CHECKPOINT does not
    // cancel it).
    expect(r.events.map(e => e.kind)).toEqual(['user']);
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
    expect(r.events.map(e => e.kind)).toEqual(['user']);
    // The interim "Wait…" must NOT survive; only the real final is held.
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
    expect(r.events.map(e => e.kind)).toEqual(['user']);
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
    expect(r.events).toHaveLength(0);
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
    expect(r.events.map(e => e.kind)).toEqual(['user']);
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
    expect(r.events.map(e => e.kind)).toEqual(['user']);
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
    expect(r.events.map(e => e.kind)).toEqual(['user']);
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
    expect(r.events.map(e => e.kind)).toEqual(['user']);
    expect(r.state.provisionalFinal).toBeUndefined();
    expect(r.state.hasPendingTask).toBeUndefined();
  });

  it('newest content-only step wins and replaces the earlier held candidate', () => {
    writeFileSync(path, [
      line(userRecord('q')),
      line(plannerStep({ content: '第一版结论', step: 1 })),
      line(plannerStep({ content: '修正后的结论', step: 2, createdAt: '2026-09-29T03:00:30Z' })),
    ].join(''));
    const r = drainAntigravityTranscript(path, 0);
    expect(r.events.map(e => e.kind)).toEqual(['user']);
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
    expect(r.events.map(e => e.kind)).toEqual(['user']);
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
    expect(finalDrain.state).toEqual({});
    expect(finalDrain.events.map(e => e.text)).toEqual(['两个任务全部完成。']);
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
    expect(finalDrain.events.map(event => event.text)).toEqual(['两个后台任务均已完成。']);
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
