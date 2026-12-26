import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  appendFileSync,
  mkdtempSync,
  renameSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  clearAntigravityTranscriptTurnState,
  drainAntigravityTranscript,
  drainAntigravityTranscriptForRestartScan,
  mapAntigravityCompactOffsetToFull,
  mapAntigravityFullOffsetToCompact,
  type AntigravityTranscriptState,
} from '../src/services/antigravity-transcript.js';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import { checkpointCodexAdoptTurns } from '../src/services/codex-adopt-recovery.js';
import { readBridgeTurnJournal } from '../src/services/bridge-turn-journal.js';

let dir: string;
let path: string;
let replacementSeq = 0;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'botmux-antigravity-reanchor-'));
  path = join(dir, 'transcript_full.jsonl');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const line = (record: unknown): string => `${JSON.stringify(record)}\n`;
const at = (second: number): string => new Date(Date.parse('2026-12-01T00:00:00Z') + second * 1000).toISOString();

function user(step: number, text: string, second = step): Record<string, unknown> {
  return {
    step_index: step,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: at(second),
    content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>m</ADDITIONAL_METADATA>`,
  };
}

function answer(step: number, text: string, second = step): Record<string, unknown> {
  return {
    step_index: step,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: at(second),
    content: text,
  };
}

function checkpoint(step: number, bytes: number): Record<string, unknown> {
  return {
    step_index: step,
    source: 'SYSTEM',
    type: 'CHECKPOINT',
    status: 'DONE',
    created_at: at(step),
    content: 'x'.repeat(bytes),
  };
}

function replaceFile(content: string): void {
  const temporary = join(dir, `replacement-${++replacementSeq}.jsonl`);
  writeFileSync(temporary, content);
  renameSync(temporary, path);
}

function jsonState(state: AntigravityTranscriptState): AntigravityTranscriptState {
  return JSON.parse(JSON.stringify(state)) as AntigravityTranscriptState;
}

function drainOldTurn(flush = true) {
  const oldText = [
    line(user(10, 'old request')),
    line(answer(11, 'OLD_ANSWER')),
    line(checkpoint(12, 4096)),
  ].join('');
  writeFileSync(path, oldText);
  const first = drainAntigravityTranscript(path, 0);
  expect(first.events.filter(event => event.kind === 'user').map(event => event.text)).toEqual(['old request']);
  const settled = flush
    ? drainAntigravityTranscript(path, first.newOffset, first.state, { flushTrailingFinal: true })
    : first;
  if (flush) {
    expect(settled.events.filter(event => event.kind === 'assistant_final').map(event => event.text))
      .toEqual(['OLD_ANSWER']);
  }
  return { oldText, first, settled, oldOffset: settled.newOffset, state: jsonState(settled.state) };
}

describe('restart steps across transcript generations', () => {
  const stop = (step: number) => ({
    step_index: step, type: 'SYSTEM_MESSAGE', created_at: at(step),
    content: '[Message] sender=system content=[Notice] All your subagents and background tasks have been stopped due to server restart.',
  });
  const running = (step: number, taskId?: string, description?: string) => ({
    step_index: step, type: 'GENERIC', status: 'RUNNING', created_at: at(step),
    content: 'Tool is running as a background task' + (taskId ? ` with task id: ${taskId}\nTask Description: ${description}` : ''),
  });
  const truncateContent = (record: Record<string, unknown>, content = '<truncated>') => ({
    ...record, content, truncated_fields: ['content'],
  });

  function mapTruncatedCompactPrefix(
    prefix: Record<string, unknown>[], truncatedStep: number, content?: string, compactFields?: Record<string, unknown>,
  ) {
    const compact = join(dir, 'transcript.jsonl');
    writeFileSync(path, prefix.map(line).join(''));
    writeFileSync(compact, prefix.map(row => line(row.step_index === truncatedStep
      ? { ...truncateContent(row, content), ...compactFields } : row)).join(''));
    const first = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
    const compactOffset = mapAntigravityFullOffsetToCompact(path, first.newOffset, compact);
    expect(compactOffset).toBe(statSync(compact).size);
    return { first, compact, compactOffset: compactOffset! };
  }

  it.each(['compact', 'compact after full disappears', 'compact with visible notice prefix', 'back to full'])('keeps the anonymous wait across a truncated restart notice (%s)', target => {
    const content = target === 'compact with visible notice prefix'
      ? '[Message] sender=system content=[Notice] All your subagents <truncated 37 bytes> due to server restart.' : undefined;
    const { first, compact, compactOffset } = mapTruncatedCompactPrefix([
      user(50, 'First request'), stop(51), answer(52, 'First answer'), checkpoint(53, 128),
    ], 51, content);
    expect(first.state.lastServerRestartStep).toBe(51);
    if (target === 'compact after full disappears') rmSync(path);
    let previous = first;
    let offset = compactOffset;
    let destination = compact;
    if (target === 'back to full') {
      previous = drainAntigravityTranscript(compact, offset, first.state);
      const fullOffset = mapAntigravityCompactOffsetToFull(compact, previous.newOffset, path);
      expect(fullOffset).toBe(first.newOffset);
      offset = fullOffset!;
      destination = path;
    }
    appendFileSync(destination, [
      user(60, 'Start another command'), running(61),
      { step_index: 50, type: 'SYSTEM_MESSAGE', content: 'Task work/task-old finished' },
      answer(63, 'Waiting for the new command'),
    ].map(line).join(''));
    const replay = drainAntigravityTranscript(destination, offset, previous.state, { flushTrailingFinal: true });
    expect(replay.reanchored).toBe(true);
    expect({
      boundary: replay.state.lastServerRestartStep,
      pending: !!replay.state.hasPendingTask,
      anonymous: !!replay.state.hasPendingAnonymousTask,
      finals: replay.events.filter(event => event.kind === 'assistant_final').map(event => event.text),
    }).toEqual({ boundary: 51, pending: true, anonymous: true, finals: [] });
  });

  it.each(['rewritten content', 'reordered rows', 'new inode', 'unreadable path'])('resets a mapped boundary after full changes (%s)', change => {
    const notice = stop(1);
    const prefix = [user(0, 'First request'), notice, answer(2, 'First answer')];
    const { first, compact, compactOffset } = mapTruncatedCompactPrefix(prefix, 1);
    const progress = { ...notice, content: 'Progress'.padEnd(notice.content.length) };
    const updated = change === 'reordered rows' ? [prefix[2], notice, prefix[0]] : [prefix[0], progress, prefix[2]];
    const fullText = updated.map(line).join('');
    expect(Buffer.byteLength(fullText)).toBe(first.newOffset);
    if (change === 'new inode') replaceFile(prefix.map(line).join(''));
    else if (change === 'unreadable path') {
      rmSync(path);
      symlinkSync(path, path);
    } else writeFileSync(path, fullText);
    const compactText = updated.map(row => line(row === notice || row === progress ? truncateContent(notice) : row)).join('');
    expect(Buffer.byteLength(compactText)).toBe(compactOffset);
    writeFileSync(compact, compactText + line(running(1)) + line(answer(3, 'Waiting for the command')));
    const replay = drainAntigravityTranscript(compact, compactOffset, first.state, { flushTrailingFinal: true });
    expect(replay.state.lastServerRestartStep).toBeUndefined();
    expect(replay.state.hasPendingAnonymousTask).toBe(true);
    expect(replay.events.filter(event => event.kind === 'assistant_final')).toEqual([]);
  });

  const preamble = 'The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.';
  it.each(['append', 'remove', 'rewrite'])('checks the full prefix again after a concurrent %s', change => {
    const notice = stop(51);
    const prefix = [user(50, 'First request'), notice, answer(52, 'First answer')];
    const { first, compact, compactOffset } = mapTruncatedCompactPrefix(prefix, 51);
    appendFileSync(compact, line(running(1)) + line(answer(53, 'Wait')));

    // Change the file after reading a full-only row, before the scanner
    // validates the snapshot. A plain append leaves the consumed bytes intact.
    const parse = JSON.parse;
    const fullOnly = JSON.stringify(notice);
    let changed = false;
    const reader = vi.spyOn(JSON, 'parse').mockImplementation((text, reviver) => {
      if (text === fullOnly && !changed) {
        changed = true;
        if (change === 'append') appendFileSync(path, line(checkpoint(60, 8)));
        else if (change === 'remove') rmSync(path);
        else writeFileSync(path, [prefix[0], { ...notice, content: 'Progress' }, prefix[2]].map(line).join(''));
      }
      return parse(text, reviver);
    });
    try {
      const replay = drainAntigravityTranscript(compact, compactOffset, first.state);
      expect(changed).toBe(true);
      expect(replay.state.lastServerRestartStep).toBe(change === 'rewrite' ? undefined : 51);
      expect(!!replay.state.hasPendingAnonymousTask).toBe(change === 'rewrite');
    } finally {
      reader.mockRestore();
    }
  });

  it('accepts cuts throughout the native stop envelope, metadata and notice', () => {
    const header = stop(51).content.replace('sender=system', 'timestamp=12:00 sender=system origin=service priority=MESSAGE_PRIORITY_LOW');
    const visible = `${preamble}\r\n<SYSTEM_MESSAGE>\r\n${header}`;
    const suffix = '\r\n</SYSTEM_MESSAGE>';
    const prefix = [user(50, 'First request'), { ...stop(51), content: visible + suffix }, answer(52, 'First answer')];
    for (let length = 0; length < visible.length; length++) {
      const head = visible.slice(0, length);
      const { first, compact, compactOffset } = mapTruncatedCompactPrefix(prefix, 51,
        `${head}\n<truncated ${visible.length - length} bytes>\n${suffix}`);
      rmSync(path);
      const moved = drainAntigravityTranscript(compact, compactOffset, first.state);
      expect(moved.state.lastServerRestartStep, head).toBe(51);
    }
  });

  it.each(['bare', 'native envelope'])('keeps a multiline clipped stop after full disappears (%s)', format => {
    const notice = stop(51);
    const content = format === 'bare' ? notice.content : `${preamble}\n<SYSTEM_MESSAGE>\n${notice.content}\n</SYSTEM_MESSAGE>`;
    const compactContent = content.replace('and background tasks have been stopped', '\n<truncated 37 bytes>\n');
    const { first, compact, compactOffset } = mapTruncatedCompactPrefix([
      user(50, 'First request'), { ...notice, content }, answer(52, 'First answer'),
    ], 51, compactContent);
    rmSync(path);
    appendFileSync(compact, [
      user(60, 'Start another command'), running(61),
      { step_index: 50, type: 'SYSTEM_MESSAGE', content: 'Task work/task-old finished' }, answer(63, 'Wait'),
    ].map(line).join(''));
    const replay = drainAntigravityTranscript(compact, compactOffset, first.state, { flushTrailingFinal: true });
    expect(replay.state.lastServerRestartStep).toBe(51);
    expect(replay.state.hasPendingAnonymousTask).toBe(true);
    expect(replay.events.filter(event => event.kind === 'assistant_final')).toEqual([]);
  });

  it('keeps a sender quoted in a clipped notice body out of the header', () => {
    const head = '[Message] timestamp=12:00 ';
    const tail = ' sender=agent-other';
    const content = stop(51).content.replace('[Message] ', head) + ' Previous sender:' + tail;
    const { first, compact, compactOffset } = mapTruncatedCompactPrefix([
      user(50, 'First request'), { ...stop(51), content }, answer(52, 'First answer'),
    ], 51, `${head}\n<truncated 137 bytes>\n${tail}`);
    rmSync(path);
    const replay = drainAntigravityTranscript(compact, compactOffset, first.state);
    expect(replay.state.lastServerRestartStep).toBe(51);
  });

  it.each([
    ['reminder', 'Reminder: check the logs'],
    ['quoted notice', `A tool reported:\n<SYSTEM_MESSAGE>\n${stop(51).content}\n</SYSTEM_MESSAGE>`],
    ['missing sender', stop(51).content.replace('sender=system ', '')],
    ['wrong completed sender', '[Message] sender=agent-other sender=system content=[Notice] All your'],
    ['contradictory notice text', '[Message] sender=system content=[Notice] All your running tasks'],
  ])('rejects a clipped %s after full disappears', (_kind, head) => {
    const { first, compact, compactOffset } = mapTruncatedCompactPrefix([
      user(50, 'First request'), stop(51), answer(52, 'First answer'),
    ], 51, `${head}\n<truncated 500 bytes>\nremaining`);
    rmSync(path);
    appendFileSync(compact, line(running(1)) + line(answer(2, 'Wait')));
    const replay = drainAntigravityTranscript(compact, compactOffset, first.state, { flushTrailingFinal: true });
    expect(replay.state.lastServerRestartStep).toBeUndefined();
    expect(replay.state.hasPendingAnonymousTask).toBe(true);
    expect(replay.events.filter(event => event.kind === 'assistant_final')).toEqual([]);
  });

  it.each(['head', 'tail', 'source'])('checks the clipped %s against the present full row', change => {
    const notice = { ...stop(51), source: 'SYSTEM' };
    const head = change === 'head' ? 'Unrelated' : '[Message] sender=system content=[Notice] All your';
    const tail = change === 'tail' ? 'unrelated' : 'server restart.';
    const { first, compact, compactOffset } = mapTruncatedCompactPrefix([
      user(50, 'First request'), notice, answer(52, 'First answer'),
    ], 51, `${head}\n<truncated 40 bytes>\n${tail}`, { source: change === 'source' ? 'MODEL' : 'SYSTEM' });
    appendFileSync(compact, line(running(1)) + line(answer(2, 'Wait')));
    const replay = drainAntigravityTranscript(compact, compactOffset, first.state, { flushTrailingFinal: true });
    expect(replay.state.lastServerRestartStep).toBeUndefined();
    expect(replay.state.hasPendingAnonymousTask).toBe(true);
    expect(replay.events.filter(event => event.kind === 'assistant_final')).toEqual([]);
  });

  it.each([
    ['partial child ID', 'Created the following subagent:\n{"conversationId":"agent-ch', true],
    ['partial timestamp', 'Completed At: 2026-', true],
    ['metadata before child', 'Created At: now\r\nCompleted At: later\r\nCreated the following subagent: { "conversationId" : "agent-child"', true],
    ['tool output', 'Exit code 0\nstdout: hello world', false],
    ['different child ID', 'Created the following subagent:\n{"conversationId":"another', false],
    ['closed shorter ID', 'Created the following subagent:\n{"conversationId":"agent"', false],
  ] as const)('checks a clipped child launch after full disappears (%s)', (_kind, head, sameChild) => {
    const child = 'agent-child';
    const created = { step_index: 55, type: 'GENERIC', status: 'DONE', content: `Created the following subagent:\n{"conversationId":"${child}"}` };
    const { first, compact, compactOffset } = mapTruncatedCompactPrefix([
      stop(45), user(50, 'Launch a child'), created, user(56, 'Follow up'), answer(57, 'Follow-up answer'),
    ], 55, `${head}\n<truncated 12 bytes>\ndone`);
    rmSync(path);
    const moved = drainAntigravityTranscript(compact, compactOffset, first.state);
    expect(moved.state.lastServerRestartStep).toBe(sameChild ? 45 : undefined);
    expect(moved.state.foldedCommandRuns?.find(run => run.taskId === child)?.runningStep).toBe(sameChild ? 55 : undefined);
    appendFileSync(compact, line(stop(54)));
    const stopped = drainAntigravityTranscript(compact, moved.newOffset, moved.state);
    expect(stopped.state.releasedOrphanTaskIds?.includes(child) ?? false).toBe(!sameChild);
  });

  it.each([
    ['command', 'Tool is running as a background task with task id: work/task-b', true],
    ['timer', 'Command running as a background task with task id: work/task-t', true],
    ['command', 'Created At: now\r\nrunning as a background task with task id: work/task-build\r\nTask Desc', true],
    ['timer', 'Cre', true],
    ['command', 'Tool is running as a background task with task id: work/task-b ', false],
    ['timer', 'Tool is running as a background task with task id: work/task-other', false],
    ['command', 'Tool is running as a background task with task id: |', false],
    ['command', 'Tool is running as a background task with task id: | previous task id: work/task-build', false],
    ['command', 'Tool is running as a background task\nTask Description: Build', false],
    ['command', 'stdout: done with task id: work/task-build', false],
  ] as const)('checks a clipped %s launch after full disappears (%s)', (kind, head, sameLaunch) => {
    const timer = kind === 'timer';
    const id = timer ? 'work/task-timer' : 'work/task-build';
    const planner = { ...answer(54, ''), tool_calls: [{ name: 'schedule', args: { DurationSeconds: 30, Prompt: 'Check' } }] };
    const { first, compact, compactOffset } = mapTruncatedCompactPrefix([
      stop(45), user(50, 'Start work'), ...(timer ? [planner] : []),
      running(55, id, timer ? 'Timer: 30s, Prompt: Check' : 'Build'), user(56, 'Follow up'), answer(57, 'Follow-up answer'),
    ], 55, `${head}\n<truncated 12 bytes>\ndone`);
    rmSync(path);
    const moved = drainAntigravityTranscript(compact, compactOffset, first.state);
    expect(moved.state.lastServerRestartStep).toBe(sameLaunch ? 45 : undefined);
    const launchStep = timer ? moved.state.backgroundLaunchSteps?.[id]
      : moved.state.foldedCommandRuns?.find(run => run.taskId === id)?.runningStep;
    expect(launchStep).toBe(sameLaunch ? 55 : undefined);
    appendFileSync(compact, line(stop(54)));
    const stopped = drainAntigravityTranscript(compact, moved.newOffset, moved.state);
    if (timer) {
      expect(stopped.events.filter(event => event.kind === 'scheduled_task_retired').map(event => event.scheduledTaskId))
        .toEqual(sameLaunch ? [] : [id]);
    } else {
      expect(stopped.state.releasedOrphanTaskIds?.includes(id) ?? false).toBe(!sameLaunch);
    }
  });

  it.each([
    ['truncated phrase', 'Command runn', true],
    ['complete anonymous header', 'Tool is running as a background task\nTask Description: Check', true],
    ['named ID', 'Tool is running as a background task with task id: work/task-other', false],
    ['ID label', 'Tool is running as a background task with task id: ', false],
    ['unrelated output', 'Listening for a background task', false],
  ] as const)('checks an anonymous launch after full disappears (%s)', (_kind, head, sameLaunch) => {
    const { first, compact, compactOffset } = mapTruncatedCompactPrefix([
      stop(45), user(50, 'Start a command'), running(55),
    ], 55, `${head}\n<truncated 30 bytes>\nresult`);
    rmSync(path);
    const moved = drainAntigravityTranscript(compact, compactOffset, first.state);
    expect(moved.state.lastServerRestartStep).toBe(sameLaunch ? 45 : undefined);
    expect(moved.state.pendingTaskRunningStep).toBe(sameLaunch ? 55 : undefined);
  });

  it.each(['folded command', 'partial command ID', 'legacy command', 'cron'])('preserves a newer launch across a truncated %s record', kind => {
    const command = 'work/task-build';
    const cron = 'work/task-cron';
    const launch = { ...running(55, command, 'Build'), ...(kind === 'legacy command' ? { status: undefined } : {}) };
    const content = kind === 'partial command ID' ? launch.content.replace('build', 'b<truncated 3 bytes>d') : undefined;
    const { first, compact, compactOffset } = mapTruncatedCompactPrefix([
      user(50, 'Start a build'), launch, user(56, 'Schedule a check'),
      { ...answer(57, ''), tool_calls: [{ name: 'schedule', args: { IsDaemon: true, CronExpression: '0 10 * * *', Prompt: 'Check' } }] },
      running(58, cron, 'Cron: 0 10 * * *, Prompt: Check'), answer(59, 'Scheduled'),
    ], kind === 'cron' ? 58 : 55, content);

    appendFileSync(compact, line(stop(54)));
    const replay = drainAntigravityTranscript(compact, compactOffset, first.state);
    expect(replay.events.filter(event => event.kind === 'scheduled_task_retired')).toEqual([]);
    expect(replay.state.activeDaemonTaskIds).toContain(cron);
    expect(replay.state.foldedCommandRuns).toContainEqual(expect.objectContaining({ taskId: command, runningStep: 55 }));
  });

  it.each(['step', 'order'])('resets a truncated restart boundary when the mapped prefix changes %s before drain', change => {
    const prefix = [user(50, 'First request'), stop(51), answer(52, 'First answer'), checkpoint(53, 128)];
    const { first, compact, compactOffset } = mapTruncatedCompactPrefix(prefix, 51);
    const replaced = change === 'step'
      ? [user(40, 'First request'), truncateContent(stop(51)), ...prefix.slice(2)]
      : [prefix[2], truncateContent(stop(51)), prefix[0], prefix[3]];
    writeFileSync(compact, [
      ...replaced, running(1), answer(2, 'Waiting for the command'),
    ].map(line).join(''));
    const replay = drainAntigravityTranscript(compact, compactOffset, first.state, { flushTrailingFinal: true });
    expect(replay.state.lastServerRestartStep).toBeUndefined();
    expect(replay.state.hasPendingAnonymousTask).toBe(true);
    expect(replay.events.filter(event => event.kind === 'assistant_final')).toEqual([]);
  });

  it.each(['different sender', 'different system notice'])('resets a restart boundary on a visible contradiction (%s)', change => {
    const sender = change === 'different sender' ? 'agent-other' : 'system';
    const { first, compact, compactOffset } = mapTruncatedCompactPrefix([
      user(50, 'First request'), stop(51), answer(52, 'First answer'),
    ], 51, `[Message] sender=${sender} content=Progress <truncated 500 bytes> remaining`);
    rmSync(path);
    appendFileSync(compact, line(running(1)) + line(answer(2, 'Waiting for the command')));
    const replay = drainAntigravityTranscript(compact, compactOffset, first.state, { flushTrailingFinal: true });
    expect(replay.state.lastServerRestartStep).toBeUndefined();
    expect(replay.state.hasPendingAnonymousTask).toBe(true);
    expect(replay.events.filter(event => event.kind === 'assistant_final')).toEqual([]);
  });

  it('preserves a folded child launch only with its matching compact status', () => {
    const child = 'agent-child';
    const created = { step_index: 55, type: 'GENERIC', status: 'DONE', content: `Created the following subagent:\n{"conversationId":"${child}"}` };
    const prefix = [user(50, 'Launch a child'), created, user(56, 'Follow up'), answer(57, 'Follow-up answer')];
    const { first, compact, compactOffset } = mapTruncatedCompactPrefix(prefix, 55);
    appendFileSync(compact, line(stop(54)));
    const moved = drainAntigravityTranscript(compact, compactOffset, first.state);
    expect(moved.state.foldedCommandRuns).toContainEqual(expect.objectContaining({ taskId: child, runningStep: 55 }));

    const conflicting = { ...truncateContent(created), status: 'RUNNING' };
    writeFileSync(compact, prefix.map(row => line(row === created ? conflicting : row)).join(''));
    const offset = mapAntigravityFullOffsetToCompact(path, first.newOffset, compact);
    expect(offset).toBe(statSync(compact).size);
    appendFileSync(compact, line(stop(54)));
    const replaced = drainAntigravityTranscript(compact, offset!, first.state);
    expect(replaced.state.releasedOrphanTaskIds).toContain(child);
  });

  it.each(['live', 'cold', 'replaced sibling'])('keeps a new low-step anonymous wait after a rewrite (%s)', mode => {
    const source = mode === 'replaced sibling' ? join(dir, 'transcript.jsonl') : path;
    const prefix = [user(50, 'First request'), stop(51), answer(52, 'First answer'), checkpoint(53, 4096)].map(line).join('');
    writeFileSync(source, prefix);
    const old = drainAntigravityTranscript(source, 0, {}, { flushTrailingFinal: true });
    expect(old.events.filter(event => event.kind === 'assistant_final').map(event => event.text)).toEqual(['First answer']);
    let offset = old.newOffset;
    if (source !== path) {
      writeFileSync(path, prefix);
      offset = mapAntigravityCompactOffsetToFull(source, offset, path)!;
    }
    const inode = statSync(path).ino;
    const reusedStep = source === path ? [] : [{ ...stop(51), content: '[Message] sender=agent-new content=Ready' }];
    writeFileSync(path, [user(0, 'Next request'), ...reusedStep, running(1), answer(2, 'Waiting for command')].map(line).join(''));
    expect(statSync(path).ino).toBe(inode);
    expect(statSync(path).size).toBeLessThan(old.newOffset);

    const replay = mode === 'cold'
      ? drainAntigravityTranscriptForRestartScan(path, offset, Date.parse(at(100)), old.state)
      : drainAntigravityTranscript(path, offset, old.state, { flushTrailingFinal: true });
    expect(replay.state.transcriptGeneration).toBe(1);
    expect(replay.state.hasPendingAnonymousTask).toBe(true);
    expect(replay.events.filter(event => event.kind === 'assistant_final')).toEqual([]);
  });

  it.each(['rewrite', 'sibling', 'replaced sibling'])('settles a cron and a folded command by their launch generation (%s)', mode => {
    const command = 'work/task-build';
    const cron = 'work/task-cron';
    const source = mode === 'rewrite' ? path : join(dir, 'transcript.jsonl');
    const history = [
      stop(51), running(55, command, 'Build'), user(56, 'Schedule a check'),
      { ...answer(57, ''), tool_calls: [{ name: 'schedule', args: { IsDaemon: true, CronExpression: '0 10 * * *', Prompt: 'Check' } }] },
      running(58, cron, 'Cron: 0 10 * * *, Prompt: Check'), answer(59, 'Scheduled'),
    ].map(line).join('');
    writeFileSync(source, history + line(checkpoint(60, 256)));
    const old = drainAntigravityTranscript(source, 0, {}, { flushTrailingFinal: true });
    let offset = old.newOffset;
    if (source !== path) {
      writeFileSync(path, history + line(checkpoint(60, 4096)));
      offset = mapAntigravityCompactOffsetToFull(source, offset, path)!;
      if (mode === 'sibling') appendFileSync(path, line(running(40)));
      else replaceFile([stop(51), running(55, 'work/task-other', 'Build'), running(58, 'work/task-another', 'Check'), checkpoint(0, 0)].map(line).join(''));
    } else {
      replaceFile(line(checkpoint(0, 0)));
    }
    const moved = drainAntigravityTranscript(path, offset, old.state);
    expect(moved.reanchored).toBe(true);
    expect(moved.state.hasPendingAnonymousTask).toBeUndefined();
    appendFileSync(path, line(stop(54)));
    const stopped = drainAntigravityTranscript(path, moved.newOffset, moved.state);
    if (mode === 'sibling') {
      expect(stopped.state.activeDaemonTaskIds).toContain(cron);
      expect(stopped.state.foldedCommandRuns?.map(run => run.taskId)).toContain(command);
      expect(stopped.events.filter(event => event.kind === 'scheduled_task_retired')).toEqual([]);
    } else {
      expect(stopped.state.releasedOrphanTaskIds).toContain(command);
      expect(stopped.events.filter(event => event.kind === 'scheduled_task_retired').map(event => event.scheduledTaskId)).toEqual([cron]);
    }
  });

  it.each(['running', 'awaiting its launching planner'])('discards previous-generation launch steps when a command folds beside a one-shot timer (%s)', mode => {
    const command = 'work/task-build';
    const timer = 'work/task-timer';
    writeFileSync(path, [
      user(50, 'Start tasks'),
      { ...answer(51, ''), tool_calls: [{ name: 'schedule', args: { DurationSeconds: 30, TimerCondition: 'work/task-signal', Prompt: 'Check' } }] },
      running(52, timer, 'Timer: 30s, Prompt: Check'), running(53, command, 'Build'),
      ...(mode === 'running' ? [] : [
        { step_index: 54, type: 'GENERIC', status: 'DONE', content: 'Tool result' },
        { ...answer(60, ''), tool_calls: [{ name: 'read_file', args: {} }] },
      ]),
      checkpoint(61, 4096),
    ].map(line).join(''));
    const old = drainAntigravityTranscript(path, 0);
    if (mode === 'running') expect(old.state.pendingTaskIds).toContain(command);
    else expect(old.state.taskRuns?.find(run => run.taskId === command)?.recovered).toBe(true);
    expect(old.state.oneShotScheduleTimers).toContainEqual({
      taskId: timer, runningStep: 52, timerCondition: { kind: 'sender', senderId: 'work/task-signal' },
    });
    replaceFile([user(0, 'Follow-up'), stop(1)].map(line).join(''));
    const replay = drainAntigravityTranscript(path, old.newOffset, old.state);
    expect(replay.state.releasedOrphanTaskIds).toContain(command);
    expect(replay.events.filter(event => event.kind === 'scheduled_task_retired').map(event => event.scheduledTaskId)).toEqual([timer]);
  });

  it('settles a carried anonymous wait without borrowing its previous-generation owner step', () => {
    writeFileSync(path, [user(50, 'Start command'), running(55), checkpoint(56, 4096)].map(line).join(''));
    const old = drainAntigravityTranscript(path, 0);
    expect(old.state.hasPendingAnonymousTask).toBe(true);
    replaceFile([stop(2), answer(3, 'Command stopped')].map(line).join(''));
    const replay = drainAntigravityTranscript(path, old.newOffset, old.state, { flushTrailingFinal: true });
    expect(replay.state.hasPendingAnonymousTask).toBeUndefined();
    expect(replay.events.filter(event => event.kind === 'assistant_final').map(event => event.text)).toEqual(['Command stopped']);
  });

  it.each(['rewrite', 'sibling'])('uses a stepless folded child\'s owner bound only within its original generation (%s)', mode => {
    const child = 'agent-child';
    const first = user(50, 'Launch a child');
    const created = { type: 'GENERIC', status: 'DONE', content: `Created the following subagent:\n{"conversationId":"${child}"}` };
    const tail = [user(60, 'Follow up'), answer(61, 'Follow-up answer'), checkpoint(62, 128)];
    writeFileSync(path, [first, created, ...tail].map(line).join(''));
    const old = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
    let target = path;
    let offset = old.newOffset;
    if (mode === 'sibling') {
      target = join(dir, 'transcript.jsonl');
      const compactCreate = { ...created, step_index: 51, content: '<truncated>', truncated_fields: ['content'] };
      writeFileSync(target, [first, compactCreate, ...tail].map(line).join(''));
      offset = mapAntigravityFullOffsetToCompact(path, old.newOffset, target)!;
      appendFileSync(target, line(stop(45)));
    } else {
      replaceFile(line(stop(45)));
    }
    const moved = drainAntigravityTranscript(target, offset, old.state);
    expect(moved.reanchored).toBe(true);
    if (mode === 'rewrite') expect(moved.state.releasedOrphanTaskIds).toContain(child);
    else {
      expect(moved.state.releasedOrphanTaskIds ?? []).not.toContain(child);
      appendFileSync(target, line(stop(70)));
      const stopped = drainAntigravityTranscript(target, moved.newOffset, moved.state);
      expect(stopped.state.releasedOrphanTaskIds).toContain(child);
    }
  });
});

describe('Antigravity transcript generation re-anchoring', () => {
  it.each([
    { mode: 'replace', adoptMode: false },
    { mode: 'replace', adoptMode: true },
    { mode: 'truncate', adoptMode: false },
    { mode: 'truncate', adoptMode: true },
  ])('reads a smaller $mode generation from a larger step without replay (adopt=$adoptMode)', ({ mode, adoptMode }) => {
    const old = drainOldTurn();
    const before = statSync(path);
    const newText = line(user(20, 'new request')) + line(answer(21, 'NEW_ANSWER'));
    if (mode === 'replace') replaceFile(newText);
    else writeFileSync(path, newText);
    const after = statSync(path);
    expect(after.size).toBeLessThan(old.oldOffset);
    if (mode === 'replace') expect(after.ino).not.toBe(before.ino);
    else expect(after.ino).toBe(before.ino);

    const drained = drainAntigravityTranscript(path, old.oldOffset, old.state, { adoptMode });
    expect(drained.events.filter(event => event.kind === 'user').map(event => event.text)).toEqual(['new request']);
    expect(drained.events.filter(event => event.kind === 'assistant_final')).toEqual([]);
    expect(drained.state.provisionalFinal?.text).toBe('NEW_ANSWER');
    expect(drained.newOffset).toBe(after.size);
    expect(drained.state.transcriptGeneration).toBe(1);
    expect(drained.state.transcriptMaxStepIndex).toBe(21);

    const flushed = drainAntigravityTranscript(path, drained.newOffset, jsonState(drained.state), {
      adoptMode,
      flushTrailingFinal: true,
      expectedTrailingFinal: { uuid: drained.state.provisionalFinal!.uuid, offset: drained.newOffset },
    });
    expect(flushed.events.filter(event => event.kind === 'assistant_final').map(event => event.text))
      .toEqual(['NEW_ANSWER']);
    expect(flushed.events.some(event => event.text.includes('OLD_ANSWER'))).toBe(false);
  });

  it('holds an identical old-prefix rewrite, then admits only genuinely newer steps', () => {
    const old = drainOldTurn();
    const oldPrefix = line(user(10, 'old request')) + line(answer(11, 'OLD_ANSWER'));
    replaceFile(oldPrefix);

    const held = drainAntigravityTranscript(path, old.oldOffset, old.state);
    expect(held.events).toEqual([]);
    expect(held.newOffset).toBe(old.oldOffset);
    expect(held.state).toEqual(old.state);

    appendFileSync(path, line(user(20, 'new request')) + line(answer(21, 'NEW_ANSWER')));
    const drained = drainAntigravityTranscript(path, held.newOffset, held.state);
    expect(drained.events.filter(event => event.kind === 'user').map(event => event.text)).toEqual(['new request']);
    expect(drained.events.filter(event => event.kind === 'assistant_final')).toEqual([]);
    expect(drained.state.provisionalFinal?.text).toBe('NEW_ANSWER');
    expect(drained.events.some(event => event.text.includes('OLD_ANSWER'))).toBe(false);
  });

  it('releases a held final after an identical complete inode replacement at EOF', () => {
    const old = drainOldTurn(false);
    replaceFile(old.oldText);
    const candidate = old.state.provisionalFinal!;
    const flushed = drainAntigravityTranscript(path, old.oldOffset, old.state, {
      flushTrailingFinal: true,
      expectedTrailingFinal: { uuid: candidate.uuid, offset: old.oldOffset },
    });
    expect(flushed.events.filter(event => event.kind === 'assistant_final').map(event => event.text))
      .toEqual(['OLD_ANSWER']);
    expect(flushed.newOffset).toBe(old.oldOffset);
    expect(flushed.state.provisionalFinal).toBeUndefined();
  });

  it('waits for a torn replacement tail and resumes at its durable byte frontier', () => {
    const old = drainOldTurn();
    const finalText = JSON.stringify(answer(21, 'NEW_ANSWER'));
    const splitAt = 24;
    replaceFile(line(user(20, 'new request')) + finalText.slice(0, splitAt));

    const partial = drainAntigravityTranscript(path, old.oldOffset, old.state);
    expect(partial.events.filter(event => event.kind === 'user').map(event => event.text)).toEqual(['new request']);
    expect(partial.pendingTail).toBe(finalText.slice(0, splitAt));
    expect(partial.newOffset).toBe(Buffer.byteLength(line(user(20, 'new request'))));
    expect(partial.state.provisionalFinal).toBeUndefined();

    appendFileSync(path, finalText.slice(splitAt));
    const completed = drainAntigravityTranscript(path, partial.newOffset, partial.state);
    expect(completed.events).toEqual([]);
    expect(completed.pendingTail).toBe('');
    expect(completed.state.provisionalFinal?.text).toBe('NEW_ANSWER');
    expect(completed.newOffset).toBe(statSync(path).size);
  });

  it('does not treat an incomplete first new record as generation evidence', () => {
    const old = drainOldTurn();
    const encoded = JSON.stringify(user(20, 'new request'));
    replaceFile(encoded.slice(0, 30));

    const held = drainAntigravityTranscript(path, old.oldOffset, old.state);
    expect(held.events).toEqual([]);
    expect(held.newOffset).toBe(old.oldOffset);
    expect(held.state).toEqual(old.state);

    appendFileSync(path, `${encoded.slice(30)}\n`);
    const drained = drainAntigravityTranscript(path, held.newOffset, held.state);
    expect(drained.events.filter(event => event.kind === 'user').map(event => event.text)).toEqual(['new request']);
    expect(drained.newOffset).toBe(Buffer.byteLength(encoded) + 1);
  });

  it('backfills a legacy state from the consumed prefix without emitting its history', () => {
    writeFileSync(path, line(user(1, 'historical request')) + line(answer(2, 'HISTORICAL_ANSWER')));
    const legacyOffset = statSync(path).size;
    appendFileSync(path, line(user(3, 'first post-upgrade request')));

    // A pre-upgrade state has no path, inode, generation, or consumed identities.
    const upgraded = drainAntigravityTranscript(path, legacyOffset, {});
    expect(upgraded.events.filter(event => event.kind === 'user').map(event => event.text))
      .toEqual(['first post-upgrade request']);
    expect(upgraded.events.some(event => event.text.includes('HISTORICAL_ANSWER'))).toBe(false);
    expect(upgraded.state.transcriptFileIdentity).toBeDefined();
    expect(upgraded.state.transcriptMaxStepIndex).toBe(3);

    writeFileSync(path, line(user(10, 'after legacy upgrade')) + line(answer(11, 'RECOVERED_ANSWER')));
    const recovered = drainAntigravityTranscript(path, upgraded.newOffset, jsonState(upgraded.state));
    expect(recovered.events.filter(event => event.kind === 'user').map(event => event.text))
      .toEqual(['after legacy upgrade']);
    expect(recovered.state.provisionalFinal?.text).toBe('RECOVERED_ANSWER');
  });

  it('fails closed when an old state first appears after the file has already shrunk', () => {
    writeFileSync(path, line(user(1, 'unknown old history')) + line(answer(2, 'UNKNOWN_OLD_ANSWER'))
      + line(checkpoint(3, 4096)));
    const legacyOffset = statSync(path).size;
    replaceFile(line(user(3, 'ambiguous replacement')) + line(answer(4, 'AMBIGUOUS_ANSWER')));

    const result = drainAntigravityTranscript(path, legacyOffset, {});
    expect(result.events).toEqual([]);
    expect(result.newOffset).toBe(legacyOffset);
    expect(result.state).toEqual({});
  });

  it('generation-qualifies same-offset event UUIDs so the live queue does not drop a new turn', () => {
    const old = drainOldTurn();
    const oldUser = old.first.events.find(event => event.kind === 'user')!;
    const queue = new CodexBridgeQueue();
    queue.absorb([...old.first.events, ...old.settled.events]);

    replaceFile(line(user(20, 'new request')) + line(answer(21, 'NEW_ANSWER')));
    const drained = drainAntigravityTranscript(path, old.oldOffset, old.state);
    const newUser = drained.events.find(event => event.kind === 'user')!;
    expect(newUser.uuid).not.toBe(oldUser.uuid);
    expect(newUser.rolloutPath).toBe(path);
    expect(newUser.rolloutOffset).toBe(0);

    queue.mark('om_new', 'new request', Date.parse(at(20)));
    queue.ingest(drained.events);
    const flushed = drainAntigravityTranscript(path, drained.newOffset, drained.state, { flushTrailingFinal: true });
    queue.ingest(flushed.events);
    expect(queue.drainEmittable()).toEqual([expect.objectContaining({
      turnId: 'om_new', finalText: 'NEW_ANSWER',
    })]);
  });

  it.each(['truncate', 'replace'] as const)('detects an equal-EOF rewrite preserving the tail sample (%s)', mode => {
    const fixedTail = line(checkpoint(12, 8192));
    const insertion = line(user(20, 'hidden equal-size insertion'));
    const prefix = (padding: number) => line(user(10, 'prefix request')) + line(checkpoint(11, padding));
    const oldText = prefix(8192) + fixedTail;
    writeFileSync(path, oldText);
    const first = drainAntigravityTranscript(path, 0);
    const oldOffset = first.newOffset;
    const oldTail = readFileSync(path).subarray(-4096);
    const before = statSync(path);

    const newText = prefix(8192 - Buffer.byteLength(insertion)) + insertion + fixedTail;
    if (mode === 'replace') replaceFile(newText);
    else writeFileSync(path, newText);
    utimesSync(path, new Date(), new Date(Date.now() + 5000));
    const after = statSync(path);
    expect(after.size).toBe(oldOffset);
    expect(readFileSync(path).subarray(-4096)).toEqual(oldTail);
    if (mode === 'replace') expect(after.ino).not.toBe(before.ino);
    else expect(after.ino).toBe(before.ino);

    const drained = drainAntigravityTranscript(path, oldOffset, first.state);
    expect(drained.events.filter(event => event.kind === 'user').map(event => event.text))
      .toEqual(['hidden equal-size insertion']);
    expect(drained.events.filter(event => event.text === 'prefix request')).toEqual([]);
  });

  it('preserves a late lower-step reply when higher checkpoints were consumed first', () => {
    writeFileSync(path, line(user(10, 'out of order request')) + line(checkpoint(100, 2048)));
    const first = drainAntigravityTranscript(path, 0);
    expect(first.state.transcriptMaxStepIndex).toBe(100);

    // Reorder the consumed prefix to force a generation re-anchor. Step 11 is
    // still unread even though it is below the observed maximum of 100.
    replaceFile(line(checkpoint(100, 2048)) + line(user(10, 'out of order request'))
      + line(answer(11, 'LATE_LOWER_STEP_ANSWER')) + line(checkpoint(101, 128)));
    const drained = drainAntigravityTranscript(path, first.newOffset, first.state);
    expect(drained.events.filter(event => event.kind === 'user')).toEqual([]);
    expect(drained.state.provisionalFinal?.text).toBe('LATE_LOWER_STEP_ANSWER');
    expect(drained.state.transcriptMaxStepIndex).toBe(101);
  });

  it('detects same-inode truncation even after EOF grew beyond the old offset again', () => {
    const old = drainOldTurn();
    const before = statSync(path);
    const rewritten = line(checkpoint(12, 1024)) + line(user(10, 'old request'))
      + line(answer(11, 'OLD_ANSWER')) + line(user(20, 'regrown request'))
      + line(answer(21, 'REGROWN_ANSWER')) + line(checkpoint(22, 8192));
    writeFileSync(path, rewritten);
    const after = statSync(path);
    expect(after.ino).toBe(before.ino);
    expect(after.size).toBeGreaterThan(old.oldOffset);

    const drained = drainAntigravityTranscript(path, old.oldOffset, old.state);
    expect(drained.events.filter(event => event.kind === 'user').map(event => event.text))
      .toEqual(['regrown request']);
    expect(drained.state.provisionalFinal?.text).toBe('REGROWN_ANSWER');
    expect(drained.events.some(event => event.text.includes('OLD_ANSWER'))).toBe(false);
  });

  it('re-anchors step-less legacy generations by raw record occurrence identity', () => {
    const oldUser = { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>\nlegacy old\n</USER_REQUEST>' };
    const oldAnswer = { type: 'PLANNER_RESPONSE', status: 'DONE', content: 'LEGACY_OLD_ANSWER' };
    writeFileSync(path, line(oldUser) + line(oldAnswer) + line({ type: 'CHECKPOINT', content: 'x'.repeat(4096) }));
    const first = drainAntigravityTranscript(path, 0);
    const settled = drainAntigravityTranscript(path, first.newOffset, first.state, { flushTrailingFinal: true });
    const oldOffset = settled.newOffset;

    replaceFile(line({ ...oldUser, content: '<USER_REQUEST>\nlegacy new\n</USER_REQUEST>' })
      + line({ ...oldAnswer, content: 'LEGACY_NEW_ANSWER' }));
    const drained = drainAntigravityTranscript(path, oldOffset, settled.state);
    expect(drained.events.filter(event => event.kind === 'user').map(event => event.text)).toEqual(['legacy new']);
    expect(drained.state.provisionalFinal?.text).toBe('LEGACY_NEW_ANSWER');
    expect(drained.events.some(event => event.text.includes('LEGACY_OLD_ANSWER'))).toBe(false);
  });

  it('validates a replacement that lands after compact-to-full mapping but before its first drain', () => {
    const compactPath = join(dir, 'transcript.jsonl');
    const records = line(user(1, 'first')) + line(answer(2, 'FIRST_ANSWER'));
    writeFileSync(compactPath, records);
    writeFileSync(path, records);
    const first = drainAntigravityTranscript(compactPath, 0);
    const mapped = mapAntigravityCompactOffsetToFull(compactPath, first.newOffset, path)!;

    replaceFile(line(user(20, 'replacement after mapping'))
      + line(answer(21, 'REPLACEMENT_AFTER_MAPPING')) + line(checkpoint(22, 2048)));
    expect(statSync(path).size).toBeGreaterThan(mapped);
    const drained = drainAntigravityTranscript(path, mapped, first.state);
    expect(drained.events.filter(event => event.kind === 'user').map(event => event.text))
      .toEqual(['replacement after mapping']);
    expect(drained.state.provisionalFinal?.text).toBe('REPLACEMENT_AFTER_MAPPING');
    expect(drained.state.transcriptGeneration).toBe(1);
  });

  it('filters records across an explicit compact-to-full sibling move', () => {
    const compactPath = join(dir, 'transcript.jsonl');
    const records = line(user(1, 'first')) + line(answer(2, 'FIRST_ANSWER'));
    writeFileSync(compactPath, records);
    writeFileSync(path, records);
    const first = drainAntigravityTranscript(compactPath, 0);
    const mapped = mapAntigravityCompactOffsetToFull(compactPath, first.newOffset, path);
    expect(mapped).toBe(Buffer.byteLength(records));
    appendFileSync(path, line(user(3, 'successor')));

    const moved = drainAntigravityTranscript(path, mapped!, first.state);
    expect(moved.events.filter(event => event.kind === 'user').map(event => event.text)).toEqual(['successor']);
    expect(moved.events.filter(event => event.kind === 'assistant_final').map(event => event.text))
      .toEqual(['FIRST_ANSWER']);
    expect(moved.state.transcriptGeneration).toBe(1);
    expect(moved.state.transcriptPath).toBe(path);
  });

  it('preserves cursor metadata across turn cleanup and repeated same-inode truncation', () => {
    const old = drainOldTurn();
    const cleaned = clearAntigravityTranscriptTurnState({
      ...old.state,
      provisionalFinal: old.first.state.provisionalFinal,
    });
    expect(cleaned.provisionalFinal).toBeUndefined();
    expect(cleaned.transcriptFileIdentity).toBe(old.state.transcriptFileIdentity);
    expect(cleaned.transcriptMaxStepIndex).toBe(old.state.transcriptMaxStepIndex);

    writeFileSync(path, line(user(20, 'generation one')) + line(answer(21, 'ANSWER_ONE'))
      + line(checkpoint(22, 2048)));
    const one = drainAntigravityTranscript(path, old.oldOffset, cleaned);
    writeFileSync(path, line(user(30, 'generation two')) + line(answer(31, 'ANSWER_TWO')));
    const two = drainAntigravityTranscript(path, one.newOffset, one.state);
    expect(two.state.transcriptGeneration).toBe(2);
    expect(two.events.find(event => event.kind === 'user')?.uuid)
      .not.toBe(one.events.find(event => event.kind === 'user')?.uuid);
    expect(two.state.provisionalFinal?.text).toBe('ANSWER_TWO');
  });

  it('persists the complete cursor with pending turns and survives a metadata-less checkpoint', () => {
    const old = drainOldTurn();
    const journalPath = join(dir, 'pending-turns.json');
    const queue = new CodexBridgeQueue();
    queue.mark('om_pending', 'pending request', Date.parse(at(20)));
    const cursor = {
      transcriptPath: old.state.transcriptPath!,
      transcriptFileIdentity: old.state.transcriptFileIdentity!,
      transcriptMaxStepIndex: old.state.transcriptMaxStepIndex,
      transcriptConsumedSteps: old.state.transcriptConsumedSteps,
      transcriptConsumedRecordIds: old.state.transcriptConsumedRecordIds,
      transcriptTail: old.state.transcriptTail,
      transcriptCursorComplete: old.state.transcriptCursorComplete,
    };
    checkpointCodexAdoptTurns(journalPath, path, queue, old.oldOffset, false, cursor);
    expect(readBridgeTurnJournal(journalPath)[0]?.antigravityCursor).toEqual(cursor);

    const advancedCursor = {
      ...cursor,
      transcriptMaxStepIndex: (cursor.transcriptMaxStepIndex ?? 0) + 10,
      transcriptTail: { ...cursor.transcriptTail!, endOffset: cursor.transcriptTail!.endOffset + 100 },
    };
    checkpointCodexAdoptTurns(journalPath, path, queue, old.oldOffset + 100, false, advancedCursor);
    expect(readBridgeTurnJournal(journalPath)[0]?.antigravityCursor).toEqual(cursor);

    // An early/legacy checkpoint with no in-memory metadata must not erase the
    // last complete durable cursor while the pending turn is still present.
    checkpointCodexAdoptTurns(journalPath, path, queue, old.oldOffset);
    expect(readBridgeTurnJournal(journalPath)[0]?.antigravityCursor).toEqual(cursor);
  });
});

describe('Antigravity restart scan re-anchoring', () => {
  const beforeMs = Date.parse(at(100));

  it('uses supplied consumed identities to scan only the new pre-restart generation', () => {
    const old = drainOldTurn();
    replaceFile([
      line(user(10, 'old request')),
      line(answer(11, 'OLD_ANSWER')),
      line(user(20, 'new request')),
      line(answer(21, 'NEW_ANSWER')),
    ].join(''));

    const scan = drainAntigravityTranscriptForRestartScan(path, old.oldOffset, beforeMs, old.state);
    expect(scan.events.filter(event => event.kind === 'user').map(event => event.text)).toEqual(['new request']);
    expect(scan.events.filter(event => event.kind === 'assistant_final').map(event => event.text)).toEqual(['NEW_ANSWER']);
    expect(scan.events.some(event => event.text.includes('OLD_ANSWER'))).toBe(false);
    expect(scan.flushedTrailingFinal?.offset).toBe(statSync(path).size);
    expect(scan.hasUnclosedTailActivity).toBe(false);
  });

  it('holds old-prefix-only rewrites and legacy already-shrunk scans instead of replaying them', () => {
    const old = drainOldTurn();
    replaceFile(line(user(10, 'old request')) + line(answer(11, 'OLD_ANSWER')));

    const held = drainAntigravityTranscriptForRestartScan(path, old.oldOffset, beforeMs, old.state);
    expect(held.events).toEqual([]);
    expect(held.flushedTrailingFinal).toBeUndefined();
    expect(held.hasUnclosedTailActivity).toBe(false);

    const legacy = drainAntigravityTranscriptForRestartScan(path, old.oldOffset, beforeMs);
    expect(legacy.events).toEqual([]);
    expect(legacy.flushedTrailingFinal).toBeUndefined();
  });

  it('does not parse the whole historical prefix for a legacy bounded restart scan', () => {
    const historical = Array.from({ length: 2000 }, (_, step) => line(checkpoint(step, 16)));
    const tail = line(user(2000, 'bounded tail')) + line(answer(2001, 'BOUNDED_ANSWER'));
    writeFileSync(path, historical.join('') + tail);
    const fromOffset = Buffer.byteLength(historical.join(''));
    const parse = vi.spyOn(JSON, 'parse');
    try {
      const scan = drainAntigravityTranscriptForRestartScan(path, fromOffset, Date.parse(at(5000)));
      expect(scan.events.filter(event => event.kind === 'assistant_final').map(event => event.text))
        .toEqual(['BOUNDED_ANSWER']);
      expect(parse.mock.calls.length).toBeLessThan(historical.length);
    } finally {
      parse.mockRestore();
    }
  });
});
