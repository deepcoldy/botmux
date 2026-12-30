/**
 * Fallback for an OSC 7501 `working` hold whose terminal report never arrives.
 *
 * Claude Code can be back at its prompt with the transcript closed while the
 * last OSC report still says `working` (lost report, or a child id that never
 * reports back). The detector then ignored every idle signal forever. The
 * release needs the transcript, OSC silence and the screen to agree.
 *
 * Run: bun x vitest run test/stale-program-status.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IdleDetector, PROGRAM_STATUS_RECORD_CAP } from '../src/utils/idle-detector.js';
import {
  ClaudeTranscriptTurnEnd,
  claudeTranscriptLatestTurnState,
  STALE_PROGRAM_STATUS_QUIET_MS,
  staleProgramStatusVerdict,
} from '../src/utils/stale-program-status.js';
import type { CliAdapter } from '../src/adapters/cli/types.js';
import type { TranscriptEvent } from '../src/services/claude-transcript.js';

function makeCli(): CliAdapter {
  return {
    id: 'test-cli',
    resolvedBin: '/usr/bin/test-cli',
    buildArgs: () => [],
    writeInput: async () => {},
    readyPattern: /❯/,
    idleToBusyPattern: /esc to interrupt/,
    systemHints: [],
    altScreen: false,
  };
}

const userLine = (uuid: string): TranscriptEvent => ({ type: 'user', uuid, message: { role: 'user', content: 'do it' } } as any);
const toolUse = (uuid: string): TranscriptEvent => ({
  type: 'assistant', uuid, message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }] },
} as any);
const finalAnswer = (uuid: string): TranscriptEvent => ({
  type: 'assistant', uuid, message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] },
} as any);
const turnDuration = (uuid: string): TranscriptEvent => ({ type: 'system', subtype: 'turn_duration', uuid } as any);
const proxyToolResponse = (row: TranscriptEvent, responseId = 'msg_proxy'): TranscriptEvent => ({
  ...row, message: { ...row.message, id: responseId, stop_reason: 'prohibited_content' },
});
const toolResult = (uuid: string): TranscriptEvent => ({
  type: 'user', uuid, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] },
});

describe('IdleDetector.releaseStaleProgramStatus', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('releases a held working record as idle and leaves authority mode', () => {
    const detector = new IdleDetector(makeCli());
    const idle = vi.fn();
    detector.onIdle(idle);
    detector.observeProgramStatus({ state: 'working' });
    detector.observeProgramStatus({ state: 'working', id: 'child' });
    expect(detector.programStatusHeldWorking()).toBe(true);
    detector.fireIdle();
    expect(idle).not.toHaveBeenCalled();

    expect(detector.releaseStaleProgramStatus()).toBe(true);
    expect(idle).toHaveBeenCalledTimes(1);
    expect(idle).toHaveBeenCalledWith('external');
    expect(detector.programStatusActive()).toBe(false);
    expect(detector.programStatusHeldWorking()).toBe(false);
    expect(detector.releaseStaleProgramStatus()).toBe(false);
    detector.dispose();
  });

  it('a later busy redraw or OSC report takes the session back to working', () => {
    const detector = new IdleDetector(makeCli());
    const busy = vi.fn();
    detector.onIdle(() => {});
    detector.onBusy(busy);
    detector.observeProgramStatus({ state: 'working' });
    detector.releaseStaleProgramStatus();

    detector.observeProgramStatus({ state: 'working' });
    expect(busy).toHaveBeenCalledTimes(1);
    expect(detector.programStatusActive()).toBe(true);
    detector.dispose();
  });

  it('never releases a blocked record — it waits on a human', () => {
    const detector = new IdleDetector(makeCli());
    const idle = vi.fn();
    detector.onIdle(idle);
    detector.observeProgramStatus({ state: 'working' });
    detector.observeProgramStatus({ state: 'blocked', id: 'perm', kind: 'permission' });
    expect(detector.programStatusHeldWorking()).toBe(false);
    expect(detector.releaseStaleProgramStatus()).toBe(false);
    expect(idle).not.toHaveBeenCalled();
    detector.dispose();
  });

  it('has nothing to release without OSC authority or after a terminal report', () => {
    const plain = new IdleDetector(makeCli());
    expect(plain.releaseStaleProgramStatus()).toBe(false);
    plain.dispose();

    const finished = new IdleDetector(makeCli());
    finished.onIdle(() => {});
    finished.observeProgramStatus({ state: 'working' });
    finished.observeProgramStatus({ state: 'done' });
    expect(finished.programStatusHeldWorking()).toBe(false);
    expect(finished.releaseStaleProgramStatus()).toBe(false);
    finished.dispose();
  });

  it('measures OSC silence from the last accepted report', () => {
    const detector = new IdleDetector(makeCli());
    expect(detector.programStatusQuietMs()).toBe(Number.POSITIVE_INFINITY);
    detector.observeProgramStatus({ state: 'working' });
    vi.advanceTimersByTime(45_000);
    expect(detector.programStatusQuietMs()).toBe(45_000);
    detector.observeProgramStatus({ state: 'working', progress: 50 });
    expect(detector.programStatusQuietMs()).toBe(0);
    detector.dispose();
  });
});

describe('completed-turn question status recovery', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000); });
  afterEach(() => { vi.useRealTimers(); });
  const detector = () => new IdleDetector({ ...makeCli(), programStatusYieldsToTranscriptTerminal: true });

  it('keeps a newly reported question, then releases its stale status after transcript completion and silence', () => {
    const d = detector();
    d.observeProgramStatus({ state: 'working' });
    d.observeProgramStatus({ state: 'blocked', id: 'ask', kind: 'question' });
    vi.advanceTimersByTime(5_000);
    expect(d.releaseStaleQuestionStatus()).toBe(false);
    d.noteTranscriptTerminal();
    d.fireIdle();
    expect(d.releaseStaleQuestionStatus()).toBe(false);
    vi.advanceTimersByTime(2_000);
    expect(d.releaseStaleQuestionStatus()).toBe(true);
    expect(d.programStatusBlock()).toBeNull();
    expect(d.programStatusActive()).toBe(false);
    d.dispose();
  });

  it.each(['permission', 'approval', undefined] as const)('preserves a concurrent %s block', kind => {
    const d = detector();
    d.observeProgramStatus({ state: 'working' });
    d.observeProgramStatus({ state: 'blocked', id: 'gate', kind });
    d.observeProgramStatus({ state: 'blocked', id: 'ask', kind: 'question' });
    d.noteTranscriptTerminal();
    d.fireIdle();
    vi.advanceTimersByTime(5_000);
    expect(d.releaseStaleQuestionStatus()).toBe(false);
    d.dispose();
  });

  it('preserves an active child even when the main transcript has ended', () => {
    const d = detector();
    d.observeProgramStatus({ state: 'working' });
    d.observeProgramStatus({ state: 'working', id: 'background' });
    d.observeProgramStatus({ state: 'blocked', id: 'ask', kind: 'question' });
    d.noteTranscriptTerminal();
    vi.advanceTimersByTime(5_000);
    expect(d.releaseStaleQuestionStatus()).toBe(false);
    d.dispose();
  });

  it('retains unknown busy children after status-table overflow', () => {
    const d = detector();
    d.observeProgramStatus({ state: 'working' });
    const count = PROGRAM_STATUS_RECORD_CAP * 4;
    for (let i = 0; i < count; i++) d.observeProgramStatus({ state: 'working', id: `background-${i}` });
    // Retire only the newest children that still fit beside the root record;
    // older evicted children have never reported a terminal.
    for (let i = count - PROGRAM_STATUS_RECORD_CAP + 1; i < count; i++) d.observeProgramStatus({ state: 'done', id: `background-${i}` });
    d.observeProgramStatus({ state: 'blocked', id: 'ask', kind: 'question' });
    d.noteTranscriptTerminal();
    vi.advanceTimersByTime(5_000);
    expect(d.releaseStaleQuestionStatus()).toBe(false);
    d.dispose();
  });

  it.each(['input', 'working', 'child-working', 'question', 'transcript'] as const)('does not reuse an old completion after a new %s cycle', change => {
    const d = detector();
    d.observeProgramStatus({ state: 'working' });
    d.observeProgramStatus({ state: 'blocked', id: 'ask', kind: 'question' });
    d.noteTranscriptTerminal();
    d.fireIdle();
    if (change === 'input') d.reset({ inputCycle: true });
    else if (change === 'transcript') d.noteTranscriptTurnStarted();
    else if (change === 'child-working') {
      d.observeProgramStatus({ state: 'working', id: 'child' });
      d.observeProgramStatus({ state: 'blocked', id: 'child', kind: 'question' });
    } else if (change === 'question') d.observeProgramStatus({ state: 'blocked', kind: 'question' });
    else d.observeProgramStatus({ state: 'working' });
    vi.advanceTimersByTime(5_000);
    expect(d.releaseStaleQuestionStatus()).toBe(false);
    d.dispose();
  });
});

describe('ClaudeTranscriptTurnEnd', () => {
  it('is closed only while the latest main-thread record ended the turn', () => {
    const end = new ClaudeTranscriptTurnEnd();
    end.observe([userLine('u1'), toolUse('a1')], 1_000);
    expect(end.endedForMs(2_000)).toBeUndefined();

    end.observe([finalAnswer('a2'), turnDuration('d1')], 3_000);
    expect(end.endedForMs(10_000)).toBe(7_000);

    // Metadata after the boundary does not reopen it.
    end.observe([{ type: 'file-history-snapshot', uuid: 's1' } as any, { type: 'queue-operation', operation: 'enqueue' } as any], 4_000);
    expect(end.endedForMs(10_000)).toBe(7_000);

    // A background-task notification (or any new prompt) reopens it.
    end.observe([userLine('u2')], 5_000);
    expect(end.endedForMs(10_000)).toBeUndefined();
  });

  it('ignores sidechain records and resets with the CLI process', () => {
    const end = new ClaudeTranscriptTurnEnd();
    end.observe([finalAnswer('a1')], 1_000);
    end.observe([{ ...userLine('side'), isSidechain: true } as any], 2_000);
    expect(end.endedForMs(5_000)).toBe(4_000);
    end.reset();
    expect(end.endedForMs(5_000)).toBeUndefined();
  });

  it('keeps same-response text open across separate ingests, then closes on the next response', () => {
    const end = new ClaudeTranscriptTurnEnd();
    end.observe([userLine('u1'), proxyToolResponse(toolUse('tool'))], 1_000);
    end.observe([toolResult('result'), { ...finalAnswer('other'), isSidechain: true }], 2_000);
    end.observe([proxyToolResponse(finalAnswer('suffix'))], 3_000);
    expect(end.endedForMs(5_000)).toBeUndefined();

    end.observe([proxyToolResponse(finalAnswer('final'), 'msg_final')], 5_000);
    expect(end.endedForMs(7_000)).toBe(2_000);
  });

  it('discards a tool response on reset before tracking a later terminal with the same ID', () => {
    const end = new ClaudeTranscriptTurnEnd();
    end.observe([proxyToolResponse(toolUse('tool'))], 1_000);
    end.reset();
    end.observe([proxyToolResponse(finalAnswer('final'))], 3_000);
    expect(end.endedForMs(5_000)).toBe(2_000);
  });
});

describe('claudeTranscriptLatestTurnState (re-attach: is the turn still running?)', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'bmx-turn-state-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
  const write = (name: string, rows: unknown[], tail = '') => {
    const path = join(dir, name);
    writeFileSync(path, rows.map(row => `${JSON.stringify(row)}\n`).join('') + tail);
    return path;
  };

  it('a tool call with no result yet leaves the turn open; its closing record closes it', () => {
    const path = write('t.jsonl', [userLine('u1'), toolUse('a1')]);
    expect(claudeTranscriptLatestTurnState(path)).toBe('open');
    appendFileSync(path, [finalAnswer('a2'), turnDuration('d1')].map(r => `${JSON.stringify(r)}\n`).join(''));
    expect(claudeTranscriptLatestTurnState(path)).toBe('closed');
  });

  it('recognizes a tool call behind same-response text, ignoring sidechain records and tool results', () => {
    const call = proxyToolResponse(toolUse('tool'));
    const suffix = proxyToolResponse(finalAnswer('suffix'));
    const path = write('proxy.jsonl', [
      userLine('u1'), call, toolResult('result'), { ...finalAnswer('side'), isSidechain: true }, suffix,
    ]);
    expect(claudeTranscriptLatestTurnState(path)).toBe('open');

    appendFileSync(path, `${JSON.stringify(turnDuration('duration'))}\n`);
    expect(claudeTranscriptLatestTurnState(path)).toBe('closed');
  });

  it('closes a tool response on a structured rate limit even without the API-error flag', () => {
    const rows = [
      proxyToolResponse(toolUse('tool')),
      { ...proxyToolResponse(finalAnswer('limit')), apiErrorStatus: 429 },
    ];
    expect(claudeTranscriptLatestTurnState(write('rate-limit.jsonl', rows))).toBe('closed');
    const end = new ClaudeTranscriptTurnEnd();
    end.observe(rows, 1_000);
    expect(end.endedForMs(3_000)).toBe(2_000);
  });

  it.each([
    ['another assistant response', proxyToolResponse(finalAnswer('other'), 'msg_other')],
    ['a new main-thread API request', { type: 'api-request', id: 'req2', querySource: 'repl_main_thread' }],
    ['another user prompt', userLine('u2')],
    ['a duration marker', turnDuration('duration')],
    ['an API error in the response', {
      ...proxyToolResponse(finalAnswer('err')), isApiErrorMessage: true, apiErrorStatus: 500,
    }],
  ] satisfies [string, TranscriptEvent][])('does not carry a tool response across %s', (_label, boundary) => {
    const call = proxyToolResponse(toolUse('tool'));
    const final = proxyToolResponse(finalAnswer('final'));
    const path = write('boundary.jsonl', [userLine('u1'), call, boundary, final]);
    expect(claudeTranscriptLatestTurnState(path)).toBe('closed');

    const end = new ClaudeTranscriptTurnEnd();
    end.observe([call, boundary, final], 1_000);
    expect(end.endedForMs(3_000)).toBe(2_000);
  });

  it('keeps a split tool response open across intra-turn peer/task-notification queued attachments', () => {
    // An intra-turn queued_command attachment (a peer progress report or an
    // absorbed task-notification) is machinery inside the running response,
    // not a new turn boundary. It must not displace the tool response identity
    // in either the backward file scan or the forward fold.
    const peer = (uuid: string): TranscriptEvent => ({
      type: 'attachment', uuid,
      attachment: {
        type: 'queued_command', commandMode: 'prompt',
        prompt: '<agent-message from="worker">Partial result</agent-message>',
        origin: { kind: 'peer', from: 'worker', senderTaskId: 'agent-1' }, isMeta: true,
      },
    } as unknown as TranscriptEvent);
    const notice = (uuid: string, taskId: string): TranscriptEvent => ({
      type: 'attachment', uuid,
      attachment: {
        type: 'queued_command', commandMode: 'task-notification',
        prompt: `<task-notification>\n<task-id>${taskId}</task-id>\n<status>completed</status>\n</task-notification>`,
      },
    } as unknown as TranscriptEvent);

    for (const attachment of [peer('peer-1'), notice('notice-1', 'agent-1')]) {
      const call = proxyToolResponse(toolUse('tool'));
      const suffix = proxyToolResponse(finalAnswer('suffix'));
      const path = write(`intra-attachment-${attachment.uuid}.jsonl`, [userLine('u1'), call, attachment, suffix]);
      expect(claudeTranscriptLatestTurnState(path)).toBe('open');
      appendFileSync(path, `${JSON.stringify(turnDuration('duration'))}\n`);
      expect(claudeTranscriptLatestTurnState(path)).toBe('closed');

      const end = new ClaudeTranscriptTurnEnd();
      end.observe([userLine('u1'), call, attachment, suffix], 1_000);
      expect(end.endedForMs(5_000)).toBeUndefined();
      end.observe([turnDuration('duration')], 6_000);
      expect(end.endedForMs(7_000)).toBe(1_000);
    }
  });

  it('returns unknown when the backward scan budget is exhausted before the sibling tool block', () => {
    // A multi-MiB tool result between the tool_use block and the same-response
    // terminal-looking suffix pushes the tool block outside the 4 MiB tail
    // window. The unresolved correlation must be reported as unknown
    // (undefined), not as a confident closed turn; the small-record control
    // still finds the sibling tool block and reports open.
    const hugeToolResult: TranscriptEvent = {
      type: 'user', uuid: 'huge-result',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'x'.repeat(5 * 1024 * 1024) }] },
    } as unknown as TranscriptEvent;
    const call = proxyToolResponse(toolUse('tool'));
    const suffix = proxyToolResponse(finalAnswer('suffix'));

    const bigPath = write('budget-exhausted.jsonl', [userLine('u1'), call, hugeToolResult, suffix]);
    expect(claudeTranscriptLatestTurnState(bigPath)).toBeUndefined();

    const smallPath = write('budget-small.jsonl', [userLine('u1'), call, toolResult('result'), suffix]);
    expect(claudeTranscriptLatestTurnState(smallPath)).toBe('open');
  });

  it('keeps the closed verdict for a whole-file scan that exhausts without resolving a sibling', () => {
    // The unknown fallback for an unresolved correlation only applies when the
    // 4 MiB tail budget clipped the scan (floor > 0). A small file scanned in
    // full (floor === 0) preserves the historical closed API semantics.
    const path = write('whole-file-unresolved.jsonl', [
      { type: 'file-history-snapshot', uuid: 's1' } as TranscriptEvent,
      proxyToolResponse(finalAnswer('only'), 'msg_only'),
    ]);
    expect(claudeTranscriptLatestTurnState(path)).toBe('closed');
  });

  it('looks past metadata and sidechain records to the latest main-thread one', () => {
    const path = write('t.jsonl', [
      userLine('u1'), finalAnswer('a1'),
      { type: 'file-history-snapshot', uuid: 's1' },
      { ...userLine('side'), isSidechain: true },
    ]);
    expect(claudeTranscriptLatestTurnState(path)).toBe('closed');
  });

  it('ignores a record still being written and answers nothing for a missing or empty file', () => {
    const path = write('t.jsonl', [userLine('u1'), finalAnswer('a1')], '{"type":"user","message":{"role":"us');
    expect(claudeTranscriptLatestTurnState(path)).toBe('closed');
    expect(claudeTranscriptLatestTurnState(join(dir, 'missing.jsonl'))).toBeUndefined();
    expect(claudeTranscriptLatestTurnState(write('empty.jsonl', []))).toBeUndefined();
  });

  it('treats user interrupts (with or without interruptedMessageId), API errors, and synthetic no-model-reply as closed', () => {
    const p1 = write('int-tool.jsonl', [
      userLine('u1'),
      toolUse('a1'),
      { type: 'user', uuid: 'int1', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } },
    ]);
    expect(claudeTranscriptLatestTurnState(p1)).toBe('closed');

    const p2 = write('int-id.jsonl', [
      userLine('u1'),
      { type: 'user', uuid: 'int2', interruptedMessageId: 'msg_1', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } },
    ]);
    expect(claudeTranscriptLatestTurnState(p2)).toBe('closed');

    const p3 = write('api-err.jsonl', [
      userLine('u1'),
      { type: 'assistant', uuid: 'e1', isApiErrorMessage: true, error: 'server_error', message: { role: 'assistant', model: '<synthetic>', stop_reason: null, content: [{ type: 'text', text: 'API Error: 500' }] } },
    ]);
    expect(claudeTranscriptLatestTurnState(p3)).toBe('closed');

    const p4 = write('synth.jsonl', [
      userLine('u1'),
      { type: 'assistant', uuid: 's1', isApiErrorMessage: false, message: { role: 'assistant', model: '<synthetic>', stop_reason: null, content: [{ type: 'text', text: 'No response requested.' }] } },
    ]);
    expect(claudeTranscriptLatestTurnState(p4)).toBe('closed');
  });

  it('ignores api-request-blob and local slash-command wrappers when scanning for open turns', () => {
    const p1 = write('blob.jsonl', [
      userLine('u1'),
      finalAnswer('a1'),
      turnDuration('d1'),
      { type: 'api-request-blob', hash: 'h1', message: { role: 'user', content: [{ type: 'text', text: 'blob copy' }] } },
    ]);
    expect(claudeTranscriptLatestTurnState(p1)).toBe('closed');

    const p2 = write('slash.jsonl', [
      userLine('u1'),
      finalAnswer('a1'),
      turnDuration('d1'),
      { type: 'user', uuid: 'c1', message: { role: 'user', content: '<command-name>/model</command-name>' } },
      { type: 'user', uuid: 'c2', message: { role: 'user', content: '<local-command-stdout>ok</local-command-stdout>' } },
    ]);
    expect(claudeTranscriptLatestTurnState(p2)).toBe('closed');
  });
});

describe('staleProgramStatusVerdict', () => {
  const quiet = STALE_PROGRAM_STATUS_QUIET_MS;
  const evidence = (over: Partial<Parameters<typeof staleProgramStatusVerdict>[0]> = {}) => ({
    heldWorking: true,
    programStatusQuietMs: quiet,
    transcriptEndedForMs: quiet,
    backgroundTasksRunning: 0,
    currentTurnBackgroundAgentsRunning: 0,
    ...over,
  });

  it('only consults the screen once the transcript and OSC have both been quiet long enough', () => {
    expect(staleProgramStatusVerdict(evidence())).toBe('check-screen');
    expect(staleProgramStatusVerdict(evidence({ programStatusQuietMs: quiet - 1 }))).toBe('wait');
    expect(staleProgramStatusVerdict(evidence({ transcriptEndedForMs: quiet - 1 }))).toBe('wait');
  });

  it('lets shell or Monitor work of the ended turn go to the screen instead of waiting forever', () => {
    // Claude Code holds `working` for a background Bash / Monitor after the
    // main turn ended. The hold belongs to that work, not to the turn: the
    // transcript closed the turn, so the model is idle. Nothing was lost, so
    // no quiet window applies — the screen decides (a painted busy footer
    // means the model started working again).
    expect(staleProgramStatusVerdict(evidence({
      programStatusQuietMs: 0,
      transcriptEndedForMs: 0,
      backgroundTasksRunning: 1,
      currentTurnBackgroundAgentsRunning: 0,
    }))).toBe('check-screen');
  });

  it('keeps waiting while a current-turn background agent is still running', () => {
    // The worker keeps the turn working until the agent's completion
    // notification is consumed. The stale-OSC fallback must not override that
    // hold merely because the main transcript turn closed.
    expect(staleProgramStatusVerdict(evidence({
      programStatusQuietMs: 0,
      transcriptEndedForMs: 0,
      backgroundTasksRunning: 1,
      currentTurnBackgroundAgentsRunning: 1,
    }))).toBe('wait');
  });

  it('stops when nothing is held or the transcript turn is still open', () => {
    expect(staleProgramStatusVerdict(evidence({ heldWorking: false, backgroundTasksRunning: 2 }))).toBe('stop');
    expect(staleProgramStatusVerdict(evidence({ transcriptEndedForMs: undefined }))).toBe('stop');
  });

  it('ignores api-request-blob records in ClaudeTranscriptTurnEnd and claudeTranscriptLatestTurnState', () => {
    const tracker = new ClaudeTranscriptTurnEnd();
    const base = 1_762_344_000_000;
    tracker.observe([
      { type: 'system', subtype: 'turn_duration', timestamp: new Date(base).toISOString() },
    ], base);
    expect(tracker.endedForMs(base + 5000)).toBe(5000);

    // Trailing user/assistant api-request-blob must NOT reopen the closed turn
    tracker.observe([
      { type: 'api-request-blob', message: { role: 'user', content: 'copied prompt' } },
      { type: 'api-request-blob', message: { role: 'assistant', content: [{ type: 'text', text: 'copied' }] } },
    ], base + 6000);
    expect(tracker.endedForMs(base + 10_000)).toBe(10_000);

    // Same for file-tail inspection
    const dir = mkdtempSync(join(tmpdir(), 'stale-blob-'));
    try {
      const file = join(dir, 'session.jsonl');
      writeFileSync(file, [
        JSON.stringify({ type: 'assistant', message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] } }),
        JSON.stringify({ type: 'system', subtype: 'turn_duration' }),
        JSON.stringify({ type: 'api-request-blob', message: { role: 'user', content: 'copied' } }),
      ].join('\n') + '\n');
      expect(claudeTranscriptLatestTurnState(file)).toBe('closed');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

