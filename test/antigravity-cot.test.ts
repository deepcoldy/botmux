import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { delay } from '../src/utils/timing.js';
import {
  extractAntigravityCotEntriesFromRecord,
  startAntigravityCot,
  stopAntigravityCot,
  stopAllAntigravityCot,
  type AntigravityCotEntry,
  type AntigravityCotTurnInput,
} from '../src/services/antigravity-cot.js';
import { isAntigravityTranscriptBusy } from '../src/adapters/cli/antigravity.js';
import * as jsonlCursor from '../src/services/jsonl-cursor.js';
import { publicReplyCardTools } from '../src/im/lark/turn-reply-card.js';
import { jsonl, writeAntigravityTwoLogs } from './helpers/antigravity-two-logs.js';

describe('antigravity-cot', () => {
  // Same-text numeric and string ids must remain distinct whether they share a
  // record or arrive in separate ones.
  it.each([
    {
      layout: 'in the same record',
      records: [[{ id: 42, name: 'run_command', args: {} }, { id: '42', name: 'read_file', args: {} }]],
    },
    {
      layout: 'across records in one turn',
      records: [[{ id: 42, name: 'run_command', args: {} }], [{ id: '42', name: 'read_file', args: {} }]],
    },
  ])('keeps numeric and same-text string ids distinct $layout', ({ records }) => {
    const pending: { id: string; name: string }[] = [];
    const entries = records.flatMap(toolCalls => extractAntigravityCotEntriesFromRecord({
      step_index: 9, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: toolCalls,
    }, pending));
    const callIds = entries.map(e => (e as { id: string }).id);
    expect(new Set(callIds).size).toBe(2);
    expect(pending.map(p => p.id)).toEqual(callIds);

    for (const content of ['result-A', 'result-B']) {
      entries.push(...extractAntigravityCotEntriesFromRecord({
        step_index: 10, source: 'MODEL', type: 'GENERIC', content,
      }, pending));
    }
    expect(publicReplyCardTools(entries, true)).toEqual([
      { id: callIds[0], name: 'run_command', subject: '', completed: true, result: 'result-A' },
      { id: callIds[1], name: 'read_file', subject: '', completed: true, result: 'result-B' },
    ]);
  });

  it('allocates unique fallback ids across records even after the pending queue empties', () => {
    const pending: { id: string; name: string }[] = [];
    const call = (rawId?: unknown) => extractAntigravityCotEntriesFromRecord({
      step_index: 9, source: 'MODEL', type: 'PLANNER_RESPONSE',
      tool_calls: [{ id: rawId, name: 'run_command', args: {} }],
    }, pending);
    const result = () => extractAntigravityCotEntriesFromRecord({
      step_index: 10, source: 'MODEL', type: 'GENERIC', content: 'ok',
    }, pending);

    const firstId = (call()[0] as { id: string }).id;
    // The first non-conflicting fallback keeps its pre-fix form for upgrades.
    expect(firstId).toBe('call_9_0');
    result();
    // Pending emptiness does not end a native turn: a repeated step/index still
    // must not reuse the id already present on the reply card.
    const secondId = (call({ value: 'not an id' })[0] as { id: string }).id;
    expect(secondId).not.toBe(firstId);
    result();
  });

  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'bmx-agy-cot-'));
  });

  afterEach(() => {
    stopAllAntigravityCot();
    vi.useRealTimers();
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  it('extractAntigravityCotEntriesFromRecord parses thinking, text, tools and results', () => {
    const pending: Array<{ id: string; name: string }> = [];

    // 1. User input
    const userRes = extractAntigravityCotEntriesFromRecord(
      { type: 'USER_INPUT', content: 'hello' },
      pending,
    );
    expect(userRes).toEqual([]);

    // 2. Planner response with thinking and tool_call
    const planRes = extractAntigravityCotEntriesFromRecord(
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        thinking: 'Let us check status',
        content: 'Running status check',
        tool_calls: [
          {
            name: 'run_command',
            args: { CommandLine: 'git status', toolAction: 'Check status' },
          },
        ],
      },
      pending,
    );

    expect(planRes.length).toBe(3);
    expect(planRes[0]).toEqual({ kind: 'thinking', text: 'Let us check status' });
    expect(planRes[1]).toEqual({ kind: 'text', text: 'Running status check' });
    expect(planRes[2]).toMatchObject({
      kind: 'tool_call',
      id: 'call_1_0',
      name: 'run_command',
      subject: 'git status',
    });
    expect(pending.length).toBe(1);

    // 3. Tool result
    const resultRes = extractAntigravityCotEntriesFromRecord(
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        content: 'On branch master\nnothing to commit',
      },
      pending,
    );

    expect(resultRes.length).toBe(1);
    expect(resultRes[0]).toEqual({
      kind: 'tool_result',
      id: 'call_1_0',
      result: 'On branch master\nnothing to commit',
    });
    expect(pending.length).toBe(0);
  });

  it('truncates oversized tool args and result', () => {
    const pending: Array<{ id: string; name: string }> = [];
    const planRes = extractAntigravityCotEntriesFromRecord(
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          {
            name: 'run_command',
            args: { CommandLine: 'x'.repeat(1000) },
          },
        ],
      },
      pending,
    );

    expect(planRes[0].kind).toBe('tool_call');
    if (planRes[0].kind === 'tool_call') {
      expect(planRes[0].args.length).toBeLessThanOrEqual(601);
      expect(planRes[0].args.endsWith('…')).toBe(true);
    }

    const resultRes = extractAntigravityCotEntriesFromRecord(
      {
        step_index: 2,
        type: 'GENERIC',
        content: 'y'.repeat(2000),
      },
      pending,
    );

    expect(resultRes[0].kind).toBe('tool_result');
    if (resultRes[0].kind === 'tool_result') {
      expect(resultRes[0].result.length).toBeLessThanOrEqual(801);
      expect(resultRes[0].result.endsWith('…')).toBe(true);
    }
  });

  it('correlates a resumed tool result without replaying earlier display entries', async () => {
    vi.useFakeTimers();
    const transcriptPath = join(tmpDir, 'resume.jsonl');
    writeFileSync(transcriptPath, jsonl([
      { type: 'USER_INPUT', content: 'old user input' },
      { step_index: 1, type: 'PLANNER_RESPONSE', thinking: 'old thinking',
        tool_calls: [{ id: 'call_pending', name: 'run_command', args: { CommandLine: 'git status' } }] },
    ]));
    const received: AntigravityCotEntry[] = [];
    startAntigravityCot('conv-resumed', entries => received.push(...entries), { transcriptPath, pollIntervalMs: 20 });
    await vi.advanceTimersByTimeAsync(40);
    expect(received).toEqual([]);
    appendFileSync(transcriptPath, jsonl([{ step_index: 2, source: 'MODEL', type: 'GENERIC', content: 'result after restore' }]));
    await vi.advanceTimersByTimeAsync(40);
    expect(received).toEqual([{ kind: 'tool_result', id: 'call_pending', result: 'result after restore' }]);
  });

  it('keeps non-conflicting legacy ids pairable when a running turn is restored after upgrade', async () => {
    vi.useFakeTimers();
    const transcriptPath = join(tmpDir, 'resume-upgrade-ids.jsonl');
    writeFileSync(transcriptPath, jsonl([
      { type: 'USER_INPUT', content: 'current turn' },
      { step_index: 7, type: 'PLANNER_RESPONSE', tool_calls: [{ id: 'legacy-string', name: 'string_tool', args: {} }] },
      { step_index: 7, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'fallback_tool', args: {} }] },
      { step_index: 7, type: 'PLANNER_RESPONSE', tool_calls: [{ id: 42, name: 'numeric_tool', args: {} }] },
    ]));
    // These are the call ids emitted by the pre-fix PR code. An in-place upgrade
    // must not orphan their already-published cards when only results remain.
    const preUpgradeCalls: AntigravityCotEntry[] = [
      { kind: 'tool_call', id: 'legacy-string', name: 'string_tool', args: '{}' },
      { kind: 'tool_call', id: 'call_7_0', name: 'fallback_tool', args: '{}' },
      { kind: 'tool_call', id: '42', name: 'numeric_tool', args: '{}' },
    ];
    const restored: AntigravityCotEntry[] = [];
    startAntigravityCot('conv-upgrade-ids', entries => restored.push(...entries), {
      transcriptPath, pollIntervalMs: 20,
    });
    appendFileSync(transcriptPath, jsonl([
      { step_index: 8, source: 'MODEL', type: 'GENERIC', content: 'string done' },
      { step_index: 9, source: 'MODEL', type: 'GENERIC', content: 'fallback done' },
      { step_index: 10, source: 'MODEL', type: 'GENERIC', content: 'numeric done' },
    ]));
    await vi.advanceTimersByTimeAsync(40);
    expect(restored.map(entry => entry.kind === 'tool_result' ? entry.id : '')).toEqual(
      preUpgradeCalls.map(entry => entry.kind === 'tool_call' ? entry.id : ''),
    );
    expect(publicReplyCardTools([...preUpgradeCalls, ...restored], true).map(tool => ({
      name: tool.name, completed: tool.completed, result: tool.result,
    }))).toEqual([
      { name: 'string_tool', completed: true, result: 'string done' },
      { name: 'fallback_tool', completed: true, result: 'fallback done' },
      { name: 'numeric_tool', completed: true, result: 'numeric done' },
    ]);
  });

  it('replays the live fallback id sequence when restoring pending tools', async () => {
    vi.useFakeTimers();
    const transcriptPath = join(tmpDir, 'resume-fallback-ids.jsonl');
    writeFileSync(transcriptPath, jsonl([
      { type: 'USER_INPUT', content: 'previous turn' },
      { step_index: 7, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'old_tool', args: {} }] },
      { step_index: 7, source: 'MODEL', type: 'GENERIC', content: 'old result' },
      { type: 'USER_INPUT', content: 'current turn' },
      { step_index: 7, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: {} }] },
      { step_index: 7, type: 'PLANNER_RESPONSE', tool_calls: [{ id: { invalid: true }, name: 'read_file', args: {} }] },
    ]));
    const live: AntigravityCotEntry[] = [];
    startAntigravityCot('conv-live-fallback-ids', entries => live.push(...entries), {
      transcriptPath, mode: 'fresh', pollIntervalMs: 20,
    });
    const liveCalls = live.filter(entry => entry.kind === 'tool_call');
    expect(liveCalls).toHaveLength(3);
    const liveIds = liveCalls.slice(-2).map(entry => entry.id);
    expect(new Set(liveIds).size).toBe(2);
    stopAntigravityCot('conv-live-fallback-ids');

    const restored: AntigravityCotEntry[] = [];
    startAntigravityCot('conv-restored-fallback-ids', entries => restored.push(...entries), {
      transcriptPath, pollIntervalMs: 20,
    });
    appendFileSync(transcriptPath, jsonl([
      { step_index: 8, source: 'MODEL', type: 'GENERIC', content: 'result-A' },
      { step_index: 9, source: 'MODEL', type: 'GENERIC', content: 'result-B' },
    ]));
    await vi.advanceTimersByTimeAsync(40);
    expect(restored).toEqual([
      { kind: 'tool_result', id: liveIds[0], result: 'result-A' },
      { kind: 'tool_result', id: liveIds[1], result: 'result-B' },
    ]);
  });

  it('restores pending tools from the latest input instead of replaying old turns', async () => {
    vi.useFakeTimers();
    const transcriptPath = join(tmpDir, 'long-history.jsonl');
    const history = jsonl(Array.from({ length: 500 }, (_, step_index) => ({ type: 'PLANNER_RESPONSE', step_index, thinking: 'old'.repeat(1000) })));
    const live = jsonl([{ type: 'USER_INPUT', content: 'current turn' },
      { type: 'PLANNER_RESPONSE', step_index: 501, tool_calls: [{ id: 'current-tool', name: 'run_command', args: {} }] }]);
    writeFileSync(transcriptPath, history + live);
    const forward = vi.spyOn(jsonlCursor, 'scanJsonlFromFd'); const entries = vi.fn();
    try {
      startAntigravityCot('conv-long-history', entries, { transcriptPath, pollIntervalMs: 20 });
      expect(forward).toHaveBeenCalled();
      expect(forward.mock.calls.some(call => call[1] === Buffer.byteLength(history))).toBe(true);
      expect(entries).not.toHaveBeenCalled();
      appendFileSync(transcriptPath, jsonl([{ type: 'GENERIC', source: 'MODEL', step_index: 502, content: 'current result' }]));
      await vi.advanceTimersByTimeAsync(40);
      expect(entries).toHaveBeenCalledWith(
        [{ kind: 'tool_result', id: 'current-tool', result: 'current result' }],
        expect.objectContaining({ text: 'current turn' }),
      );
    } finally { forward.mockRestore(); }
  });

  it('keeps the last incomplete transcript line for a later append', async () => {
    vi.useFakeTimers();
    const transcriptPath = join(tmpDir, 'partial-resume.jsonl');
    const record = JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', thinking: 'completed after attachment' });
    const split = record.length - 4;
    writeFileSync(transcriptPath, jsonl([{ type: 'USER_INPUT', content: 'old input' }]) + record.slice(0, split));
    const received: AntigravityCotEntry[] = [];
    startAntigravityCot('conv-partial', entries => received.push(...entries), { transcriptPath, pollIntervalMs: 20 });
    await vi.advanceTimersByTimeAsync(40); expect(received).toEqual([]);
    appendFileSync(transcriptPath, record.slice(split) + '\n');
    await vi.advanceTimersByTimeAsync(40);
    expect(received).toEqual([{ kind: 'thinking', text: 'completed after attachment' }]);
  });

  it('streams incremental entries from transcript file', async () => {
    const transcriptPath = join(tmpDir, 'transcript.jsonl');
    writeFileSync(transcriptPath, JSON.stringify({ type: 'USER_INPUT', content: 'test' }) + '\n');

    const received: AntigravityCotEntry[] = [];
    const ok = startAntigravityCot(
      'conv-1234',
      (entries) => {
        received.push(...entries);
      },
      {
        transcriptPath,
        mode: 'fresh',
        pollIntervalMs: 50,
      },
    );
    expect(ok).toBe(true);

    // Append new line
    const record = {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      thinking: 'Thinking about the problem',
    };
    appendFileSync(transcriptPath, JSON.stringify(record) + '\n');

    await delay(150);

    expect(received.length).toBe(1);
    expect(received[0]).toEqual({
      kind: 'thinking',
      text: 'Thinking about the problem',
    });

    stopAntigravityCot('conv-1234');
  });

  it('ignores SYSTEM:CHECKPOINT and SYSTEM:SYSTEM_MESSAGE and does not desync pendingTools', () => {
    const pending: Array<{ id: string; name: string }> = [];

    // 1. Planner response with a tool call
    const planRes = extractAntigravityCotEntriesFromRecord(
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ id: 'call_cmd_1', name: 'run_command', args: { CommandLine: 'ls' } }],
      },
      pending,
    );
    expect(planRes.length).toBe(1);
    expect(planRes[0].kind).toBe('tool_call');
    expect(pending).toEqual([{ id: 'call_cmd_1', name: 'run_command' }]);

    // 2. Intermediate checkpoint record
    const cpRes = extractAntigravityCotEntriesFromRecord(
      {
        step_index: 2,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        content: 'internal checkpoint state json',
      },
      pending,
    );
    expect(cpRes).toEqual([]);
    // pendingTools must NOT be consumed!
    expect(pending).toEqual([{ id: 'call_cmd_1', name: 'run_command' }]);

    // 3. Intermediate system message record
    const sysRes = extractAntigravityCotEntriesFromRecord(
      {
        step_index: 3,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        content: 'Background task finished',
      },
      pending,
    );
    expect(sysRes).toEqual([]);
    expect(pending).toEqual([{ id: 'call_cmd_1', name: 'run_command' }]);

    // 4. Actual tool result arrives: must bind to call_cmd_1
    const resultRes = extractAntigravityCotEntriesFromRecord(
      {
        step_index: 4,
        source: 'MODEL',
        type: 'GENERIC',
        content: 'file1.txt\nfile2.txt',
      },
      pending,
    );
    expect(resultRes).toEqual([
      {
        kind: 'tool_result',
        id: 'call_cmd_1',
        result: 'file1.txt\nfile2.txt',
      },
    ]);
    expect(pending.length).toBe(0);
  });

  it('resets pendingTools when a new user input record arrives', () => {
    const pending: Array<{ id: string; name: string }> = [{ id: 'stale_call', name: 'old_tool' }];
    const res = extractAntigravityCotEntriesFromRecord(
      {
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: 'next turn instruction',
      },
      pending,
    );
    expect(res).toEqual([]);
    expect(pending.length).toBe(0);
  });

  it('omits closing content on a tool-less PLANNER_RESPONSE while preserving its thinking', () => {
    const pending: Array<{ id: string; name: string }> = [];
    const res = extractAntigravityCotEntriesFromRecord(
      {
        step_index: 5,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        thinking: 'Synthesize final answer',
        content: 'Here is the final answer delivered on the reply card.',
      },
      pending,
    );
    expect(res).toEqual([{ kind: 'thinking', text: 'Synthesize final answer' }]);
    expect(pending).toEqual([]);
  });

  describe('transcript_full.jsonl vs the compact transcript.jsonl', () => {
    const CID = '00000000-0000-4000-8000-0000000000c0';

    async function waitFor(cond: () => boolean, timeoutMs = 3_000): Promise<void> {
      const deadline = Date.now() + timeoutMs;
      while (!cond()) {
        if (Date.now() > deadline) throw new Error('condition not met in time');
        await delay(20);
      }
    }

    const closingThinkingSeen = (entries: readonly AntigravityCotEntry[]): boolean =>
      entries.some(e => e.kind === 'thinking' && e.text === '合成的收尾思考');

    it('streams untruncated mid-turn narration and thinking from the full log without duplicating the closing answer', async () => {
      const logs = writeAntigravityTwoLogs(tmpDir, CID);
      // Add a long mid-turn narration with a tool call so compact vs full differ on an emitted CoT entry.
      const longNarration = `中间旁白开头：${'甲'.repeat(2500)}MIDDLE-NARRATION${'乙'.repeat(2500)}结尾`;
      const midStepCompact = {
        step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
        thinking: '合成思考 1',
        content: `${longNarration.slice(0, 100)}\n<truncated 4000 bytes>\n${longNarration.slice(-100)}`,
        truncated_fields: ['content'],
        tool_calls: [{ id: 'call-1', name: 'run_command', args: { CommandLine: 'echo synthetic-1' } }],
      };
      const midStepFull = {
        step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
        thinking: '合成思考 1',
        content: longNarration,
        tool_calls: [{ id: 'call-1', name: 'run_command', args: { CommandLine: 'echo synthetic-1' } }],
      };
      const compactRecords = logs.compactRecords.map((r, i) => (i === 1 ? midStepCompact : r));
      const fullRecords = logs.fullRecords.map((r, i) => (i === 1 ? midStepFull : r));
      writeFileSync(logs.compactPath, jsonl(compactRecords));
      writeFileSync(logs.fullPath, jsonl(fullRecords));

      const received: AntigravityCotEntry[] = [];
      startAntigravityCot(CID, entries => { received.push(...entries); }, { brainDir: tmpDir, mode: 'fresh', pollIntervalMs: 50 });
      await waitFor(() => closingThinkingSeen(received));
      expect(received.filter(e => e.kind === 'text').map(e => e.text)).toEqual([longNarration]);
      expect(received.filter(e => e.kind === 'thinking').map(e => e.text)).toEqual(['合成思考 1', '合成思考 23', '合成的收尾思考']);
    });

    it('moves a compact read to the full log once agy creates it, without repeating or skipping records', async () => {
      const logs = writeAntigravityTwoLogs(tmpDir, CID);
      // Reader starts in the few ms where only the compact log exists, with
      // records 0–11 already on disk (baselined as history).
      writeFileSync(logs.compactPath, jsonl(logs.compactRecords.slice(0, 12)));
      rmSync(logs.fullPath);
      const received: AntigravityCotEntry[] = [];
      startAntigravityCot(CID, entries => { received.push(...entries); }, { brainDir: tmpDir, pollIntervalMs: 50 });
      writeFileSync(logs.fullPath, jsonl(logs.fullRecords.slice(0, 12)));
      await delay(150);
      expect(received).toEqual([]);
      appendFileSync(logs.compactPath, jsonl(logs.compactRecords.slice(12)));
      appendFileSync(logs.fullPath, jsonl(logs.fullRecords.slice(12)));
      await waitFor(() => closingThinkingSeen(received));
      expect(received.filter(e => e.kind === 'text')).toEqual([]);
      // Records 12–25: tool calls on odd steps 13–23, results on even 12–24.
      expect(received.filter(e => e.kind === 'tool_call').map(e => (e as { id: string }).id))
        .toEqual(['call-13', 'call-15', 'call-17', 'call-19', 'call-21', 'call-23']);
      expect(received.filter(e => e.kind === 'tool_result')).toHaveLength(7);
    });

    it('keeps reading the compact log when agy writes no full log', async () => {
      const logs = writeAntigravityTwoLogs(tmpDir, CID, { withFull: false });
      const received: AntigravityCotEntry[] = [];
      startAntigravityCot(CID, entries => { received.push(...entries); }, { brainDir: tmpDir, mode: 'fresh', pollIntervalMs: 50 });
      await waitFor(() => closingThinkingSeen(received));
      expect(received.filter(e => e.kind === 'thinking').map(e => e.text)).toEqual(['合成思考 1', '合成思考 23', '合成的收尾思考']);
      expect(received.filter(e => e.kind === 'text')).toEqual([]);
    });

    it('tags every entry batch with its USER_INPUT boundary and unwraps the submit envelope', async () => {
      const boundary = (text: string, createdAt: string) => JSON.stringify({
        step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: createdAt,
        content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nx\n</ADDITIONAL_METADATA>`,
      });
      const planner = (text: string, createdAt: string) => JSON.stringify({
        step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
        created_at: createdAt, content: text,
        tool_calls: [{ id: `call-${createdAt}`, name: 'run_command', args: { CommandLine: 'pwd' } }],
      });
      const batches: Array<{ text: string; input?: string }> = [];
      const cid = 'cot-boundary-conv';
      const boundaryLogsDir = join(tmpDir, cid, '.system_generated', 'logs');
      const boundaryFullPath = join(boundaryLogsDir, 'transcript_full.jsonl');
      mkdirSync(boundaryLogsDir, { recursive: true });
      startAntigravityCot(cid, (entries, turnInput) => {
        batches.push({
          text: entries.filter(e => e.kind === 'text').map(e => e.text).join('|'),
          input: turnInput?.text,
        });
      }, { brainDir: tmpDir, mode: 'fresh', pollIntervalMs: 50 });

      writeFileSync(boundaryFullPath, [
        boundary('First Lark prompt', '2026-11-18T01:00:00Z'),
        planner('First progress', '2026-11-18T01:00:01Z'),
      ].join('\n') + '\n');
      await waitFor(() => batches.some(b => b.input === 'First Lark prompt'));
      expect(batches.at(-1)).toEqual({ text: 'First progress', input: 'First Lark prompt' });

      appendFileSync(boundaryFullPath, [
        boundary('Local terminal prompt', '2026-11-18T01:00:02Z'),
        planner('Local progress', '2026-11-18T01:00:03Z'),
      ].join('\n') + '\n');
      await waitFor(() => batches.some(b => b.input === 'Local terminal prompt'));
      expect(batches.at(-1)).toEqual({ text: 'Local progress', input: 'Local terminal prompt' });
      // No batch ever carries the raw envelope.
      expect(batches.every(b => !b.input?.includes('USER_REQUEST'))).toBe(true);
    });
  });

  describe('isAntigravityTranscriptBusy', () => {
    it('returns false for non-existent file or empty transcript', () => {
      expect(isAntigravityTranscriptBusy(join(tmpDir, 'not-exists.jsonl'))).toBe(false);
      const emptyFile = join(tmpDir, 'empty.jsonl');
      writeFileSync(emptyFile, '');
      expect(isAntigravityTranscriptBusy(emptyFile)).toBe(false);
    });

    it('returns true when last record is USER_INPUT or has pending tool calls', () => {
      const file = join(tmpDir, 'busy.jsonl');
      writeFileSync(
        file,
        JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'do work' }) + '\n',
      );
      expect(isAntigravityTranscriptBusy(file)).toBe(true);

      // Model started a tool call
      appendFileSync(
        file,
        JSON.stringify({
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'run_command', args: { CommandLine: 'sleep 5' } }],
        }) + '\n',
      );
      expect(isAntigravityTranscriptBusy(file)).toBe(true);

      // Tool result received
      appendFileSync(
        file,
        JSON.stringify({ source: 'MODEL', type: 'GENERIC', content: 'ok' }) + '\n',
      );
      expect(isAntigravityTranscriptBusy(file)).toBe(true);
    });

    it('returns false when last record is final PLANNER_RESPONSE without tool calls', () => {
      const file = join(tmpDir, 'idle.jsonl');
      writeFileSync(
        file,
        JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'hi' }) + '\n' +
        JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Hello there!' }) + '\n',
      );
      expect(isAntigravityTranscriptBusy(file)).toBe(false);
    });

    it('returns false when completed response is followed by cancellation or CHECKPOINT', () => {
      const file = join(tmpDir, 'canceled.jsonl');
      writeFileSync(
        file,
        JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'done' }) + '\n' +
        JSON.stringify({ source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: 'The user canceled the task.' }) + '\n',
      );
      expect(isAntigravityTranscriptBusy(file)).toBe(false);

      const checkpointFile = join(tmpDir, 'checkpoint.jsonl');
      writeFileSync(
        checkpointFile,
        JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'done' }) + '\n' +
        JSON.stringify({ source: 'SYSTEM', type: 'CHECKPOINT', content: 'state snapshot' }) + '\n',
      );
      expect(isAntigravityTranscriptBusy(checkpointFile)).toBe(false);
    });

    it('distinguishes a task cancellation callback from a turn interruption', () => {
      const file = join(tmpDir, 'task-canceled.jsonl');
      const append = (record: object) => appendFileSync(file, JSON.stringify(record) + '\n');
      append({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command' }] });
      append({ type: 'SYSTEM_MESSAGE', content: '[Message] sender=conv/task-1 priority=LOW content=Task id "conv/task-1" was canceled with result:\nTool execution was canceled' });
      expect(isAntigravityTranscriptBusy(file)).toBe(true);
      append({ type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>\nThe user canceled the task.\n</SYSTEM_MESSAGE>' });
      expect(isAntigravityTranscriptBusy(file)).toBe(false);
    });

    it('returns false on ERROR_MESSAGE after user prompt', () => {
      const file = join(tmpDir, 'error.jsonl');
      writeFileSync(
        file,
        JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'hi' }) + '\n' +
        JSON.stringify({ source: 'SYSTEM', type: 'ERROR_MESSAGE', content: 'error: generation failed' }) + '\n',
      );
      expect(isAntigravityTranscriptBusy(file)).toBe(false);
    });

    it('returns true when tool call record is longer than the former 8KB read buffer', () => {
      const file = join(tmpDir, 'large-tool-call.jsonl');
      writeFileSync(
        file,
        JSON.stringify({
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'write_file', args: { content: 'x'.repeat(10_000) } }],
        }) + '\n',
      );
      expect(isAntigravityTranscriptBusy(file)).toBe(true);
    });

    it.each(['CHECKPOINT', 'TASK_NOTIFICATION', 'SYSTEM_MESSAGE'])(
      'keeps active work busy when a large tool call is followed by %s',
      (type) => {
        const file = join(tmpDir, 'large-tool-with-notification.jsonl');
        writeFileSync(file, [
          { source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [
            { name: 'write_file', args: { content: 'x'.repeat(100_000) } },
          ] },
          { source: 'SYSTEM', type, content: 'state notification' },
        ].map(record => JSON.stringify(record)).join('\n') + '\n');

        expect(isAntigravityTranscriptBusy(file)).toBe(true);
      },
    );

    it('finds a completed response behind a large checkpoint and later notification', () => {
      const file = join(tmpDir, 'completed-before-large-checkpoint.jsonl');
      writeFileSync(file, [
        { source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'work' },
        { source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'done' },
        { source: 'SYSTEM', type: 'CHECKPOINT', content: 'x'.repeat(100_000) },
        { source: 'SYSTEM', type: 'TASK_NOTIFICATION', content: 'state notification' },
      ].map(record => JSON.stringify(record)).join('\n') + '\n');

      expect(isAntigravityTranscriptBusy(file)).toBe(false);
    });
  });

  describe('layered subagent and swarm CoT summaries', () => {
    function createConvLog(brainDir: string, cid: string): string {
      const dir = join(brainDir, cid, '.system_generated', 'logs');
      mkdirSync(dir, { recursive: true });
      const file = join(dir, 'transcript_full.jsonl');
      writeFileSync(file, '');
      return file;
    }

    it('formats readable subjects for invoke_subagent, manage_subagents, and swarm calls', () => {
      const pending: Array<{ id: string; name: string }> = [];
      const entries = extractAntigravityCotEntriesFromRecord({
        step_index: 10,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          { id: 'c1', name: 'invoke_subagent', args: { Role: '代码审查员', TypeName: 'research', Prompt: '审查改动' } },
          { id: 'c2', name: 'manage_subagents', args: { Action: 'kill', ConversationIds: ['a', 'b'] } },
          { id: 'c3', name: 'swarm', args: { action: 'add', name: 'billing-auditor', brief: '审计引擎' } },
          { id: 'c4', name: 'swarm', args: { action: 'add', name: 'worker', tasks: ['t1', 't2', 't3'] } },
          { id: 'c5', name: 'swarm', args: { action: 'title', title: '计费排查' } },
        ],
      }, pending);

      const subjects = entries.filter(e => e.kind === 'tool_call').map(e => e.subject);
      expect(subjects).toEqual([
        '代码审查员 (research)',
        'kill (2)',
        'add billing-auditor',
        'add worker ×3',
        'title · 计费排查',
      ]);
    });

    it('decodes JSON-encoded argument fields from compact transcripts', () => {
      const pending: Array<{ id: string; name: string }> = [];
      const entries = extractAntigravityCotEntriesFromRecord({
        step_index: 10,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          {
            id: 'c1',
            name: 'invoke_subagent',
            args: {
              Role: '"代码审查员"',
              TypeName: '"research"',
              Prompt: '"审查改动"',
            },
          },
          {
            id: 'c2',
            name: 'manage_subagents',
            args: { Action: '"kill"', ConversationIds: '["a","b"]' },
          },
          {
            id: 'c3',
            name: 'swarm',
            args: { action: '"add"', name: '"worker"', n: '"3"', tasks: '["t1","t2"]' },
          },
          {
            id: 'c4',
            name: 'invoke_subagent',
            args: { Role: '123', TypeName: 'research' },
          },
        ],
      }, pending);

      const subjects = entries.filter(e => e.kind === 'tool_call').map(e => e.subject);
      expect(subjects).toEqual([
        '代码审查员 (research)',
        'kill (2)',
        'add worker ×2',
        '123 (research)',
      ]);
    });

    it('reads function-call encoded tool name and arguments', () => {
      const pending: Array<{ id: string; name: string }> = [];
      const entries = extractAntigravityCotEntriesFromRecord({
        step_index: 11,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        tool_calls: [{
          id: 'fn-1',
          function: {
            name: 'swarm',
            arguments: JSON.stringify({ action: 'add', name: 'function-worker' }),
          },
        }],
      }, pending);
      expect(entries[0]).toMatchObject({
        kind: 'tool_call',
        name: 'swarm',
        subject: 'add function-worker',
      });
    });

    it('emits aggregated progress summaries, report milestones, and heartbeats for multiple subagents', async () => {
      vi.useFakeTimers();
      const mainCid = 'main-multi-sub';
      const childA = 'sub-aaa-111';
      const childB = 'sub-bbb-222';
      const mainLog = createConvLog(tmpDir, mainCid);
      const childALog = createConvLog(tmpDir, childA);
      const childBLog = createConvLog(tmpDir, childB);

      const received: AntigravityCotEntry[] = [];
      startAntigravityCot(mainCid, entries => received.push(...entries), {
        brainDir: tmpDir,
        mode: 'fresh',
        pollIntervalMs: 100,
        childInitialDelayMs: 500,
        childSummaryIntervalMs: 1_000,
        childHeartbeatIntervalMs: 2_000,
      });

      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'start parallel check' },
        {
          step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE',
          tool_calls: [
            { id: 'sub-call-1', name: 'invoke_subagent', args: { Role: '代码检索员', TypeName: 'research', Prompt: '查代码' } },
            { id: 'sub-call-2', name: 'invoke_subagent', args: { Role: '数仓核验员', TypeName: 'research', Prompt: '查数仓' } },
          ],
        },
        {
          step_index: 2, source: 'MODEL', type: 'GENERIC',
          content: `Created At: 2026-12-30T10:00:00+08:00\nCompleted At: 2026-12-30T10:00:01+08:00\nCreated the following subagent:\n{\n  "conversationId": "${childA}"\n}`,
        },
        {
          step_index: 3, source: 'MODEL', type: 'GENERIC',
          content: `Created At: 2026-12-30T10:00:00+08:00\nCompleted At: 2026-12-30T10:00:01+08:00\nCreated the following subagent:\n{\n  "conversationId": "${childB}"\n}`,
        },
      ]));

      await vi.advanceTimersByTimeAsync(150);

      // Both subagents execute tools in their own transcripts (parent log stays silent).
      appendFileSync(childALog, jsonl([
        {
          step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE',
          thinking: 'secret child reasoning must not leak',
          tool_calls: [{ name: 'read_file', args: { Path: '/repo/src/services/antigravity-cot.ts' } }],
        },
      ]));
      appendFileSync(childBLog, jsonl([
        {
          step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE',
          tool_calls: [
            { name: 'run_command', args: { CommandLine: 'echo 1', toolSummary: '查询数仓分区' } },
            { name: 'run_command', args: { CommandLine: 'echo 2', toolSummary: '核对对账差异' } },
          ],
        },
      ]));

      // Before initialDelayMs, no child summary yet.
      await vi.advanceTimersByTimeAsync(200);
      expect(received.filter(e => e.kind === 'text')).toEqual([]);

      // After initialDelayMs, one aggregated summary line covers both running subagents.
      await vi.advanceTimersByTimeAsync(400);
      const summaries = received.filter(e => e.kind === 'text').map(e => e.text);
      expect(summaries).toHaveLength(1);
      expect(summaries[0]).toContain('🔄 后台并行进展（2 路运行中）');
      expect(summaries[0]).toContain('[代码检索员] 读取文件 · antigravity-cot.ts（第 1 步）');
      expect(summaries[0]).toContain('[数仓核验员] 执行命令 · 核对对账差异（第 2 步）');
      expect(summaries[0]).not.toContain('secret child reasoning');

      // When both stay silently thinking past childHeartbeatIntervalMs, emit heartbeat.
      await vi.advanceTimersByTimeAsync(2_100);
      const textsAfterHeartbeat = received.filter(e => e.kind === 'text').map(e => e.text);
      expect(textsAfterHeartbeat.some(t => t.startsWith('⏳ 2 个子代理执行中（代码检索员、数仓核验员'))).toBe(true);

      // Unrelated SYSTEM_MESSAGE must still be filtered out; child A report surfaces as milestone.
      appendFileSync(mainLog, jsonl([
        {
          step_index: 4, source: 'SYSTEM', type: 'SYSTEM_MESSAGE',
          content: '<SYSTEM_MESSAGE>\n[上下文健康提醒] internal warning must stay hidden\n</SYSTEM_MESSAGE>',
        },
        {
          step_index: 5, source: 'SYSTEM', type: 'SYSTEM_MESSAGE',
          content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-30T02:01:00Z sender=${childA} priority=MESSAGE_PRIORITY_HIGH content=done\n</SYSTEM_MESSAGE>`,
        },
      ]));
      await vi.advanceTimersByTimeAsync(150);
      const textsAfterReport = received.filter(e => e.kind === 'text').map(e => e.text);
      expect(textsAfterReport.some(t => t.includes('上下文健康提醒'))).toBe(false);
      expect(textsAfterReport).toContain('✅ 子代理「代码检索员」已回报（1/2）');
    });

    it('tracks swarm workers, board milestones, waiting idle state, and kill cleanup', async () => {
      vi.useFakeTimers();
      const mainCid = 'main-swarm-conv';
      const worker1 = 'swarm-w1-aaa';
      const worker2 = 'swarm-w2-bbb';
      const mainLog = createConvLog(tmpDir, mainCid);
      const worker1Log = createConvLog(tmpDir, worker1);
      const worker2Log = createConvLog(tmpDir, worker2);

      const received: AntigravityCotEntry[] = [];
      startAntigravityCot(mainCid, entries => received.push(...entries), {
        brainDir: tmpDir,
        mode: 'fresh',
        pollIntervalMs: 100,
        childInitialDelayMs: 300,
        childSummaryIntervalMs: 1_000,
        childHeartbeatIntervalMs: 2_000,
        boardNotifyIntervalMs: 500,
      });

      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '/swarm audit' },
        {
          step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE',
          tool_calls: [
            { id: 'sw-1', name: 'swarm', args: { action: 'add', name: 'billing-auditor', brief: 'audit' } },
            { id: 'sw-2', name: 'swarm', args: { action: 'add', name: 'mc-verifier', brief: 'verify' } },
          ],
        },
        {
          step_index: 2, source: 'MODEL', type: 'GENERIC',
          content: `Created At: 2026-12-30T10:00:00+08:00\nCompleted At: 2026-12-30T10:00:01+08:00\n{"status":"added","name":"billing-auditor","model":"gemini-4-neon-high","conversation_id":"${worker1}"}`,
        },
        {
          step_index: 3, source: 'MODEL', type: 'GENERIC',
          content: `Created At: 2026-12-30T10:00:00+08:00\nCompleted At: 2026-12-30T10:00:01+08:00\n{"status":"added","name":"mc-verifier","model":"gemini-4-neon-high","conversation_id":"${worker2}"}`,
        },
      ]));
      await vi.advanceTimersByTimeAsync(150);

      // Worker 1 runs tool calls; worker 2 posts to board and goes idle (waiting).
      appendFileSync(worker1Log, jsonl([
        {
          step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'run_command', args: { CommandLine: 'rg fee', toolSummary: '检索计费代码' } }],
        },
      ]));
      appendFileSync(worker2Log, jsonl([
        {
          step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'post_board', args: { text: '结论已发布' } }],
        },
        {
          step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE',
          content: 'waiting on board',
        },
      ]));

      await vi.advanceTimersByTimeAsync(350);
      const texts1 = received.filter(e => e.kind === 'text').map(e => e.text);
      expect(texts1).toContain('🔹 [billing-auditor] 执行命令 · 检索计费代码（第 1 步）');

      // Swarm board message notification surfaces cleanly with throttling/dedup.
      appendFileSync(mainLog, jsonl([
        {
          step_index: 4, source: 'SYSTEM', type: 'SYSTEM_MESSAGE',
          content: '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-30T02:02:00Z sender=system priority=MESSAGE_PRIORITY_HIGH content=[swarm] new board message #5\n</SYSTEM_MESSAGE>',
        },
        {
          step_index: 5, source: 'SYSTEM', type: 'SYSTEM_MESSAGE',
          content: '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-30T02:02:01Z sender=system priority=MESSAGE_PRIORITY_HIGH content=[swarm] new board message #5\n</SYSTEM_MESSAGE>',
        },
      ]));
      await vi.advanceTimersByTimeAsync(150);
      const boardNotifs = received.filter(e => e.kind === 'text' && e.text.startsWith('🐝 Swarm 公告板更新')).map(e => e.text);
      expect(boardNotifs).toEqual(['🐝 Swarm 公告板更新（#5，活跃 1/2）']);

      // A newer sequence inside the notify interval is throttled; the next
      // sequence after the interval is emitted.
      await vi.advanceTimersByTimeAsync(100);
      appendFileSync(mainLog, jsonl([
        {
          step_index: 9, source: 'SYSTEM', type: 'SYSTEM_MESSAGE',
          content: '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-30T02:02:02Z sender=system priority=MESSAGE_PRIORITY_HIGH content=[swarm] new board message #6\n</SYSTEM_MESSAGE>',
        },
      ]));
      await vi.advanceTimersByTimeAsync(150);
      expect(received.filter(e => e.kind === 'text' && e.text.startsWith('🐝 Swarm 公告板更新')).map(e => e.text))
        .toEqual(['🐝 Swarm 公告板更新（#5，活跃 1/2）']);

      await vi.advanceTimersByTimeAsync(400);
      appendFileSync(mainLog, jsonl([
        {
          step_index: 10, source: 'SYSTEM', type: 'SYSTEM_MESSAGE',
          content: '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-30T02:02:03Z sender=system priority=MESSAGE_PRIORITY_HIGH content=[swarm] new board message #7\n</SYSTEM_MESSAGE>',
        },
      ]));
      await vi.advanceTimersByTimeAsync(150);
      expect(received.filter(e => e.kind === 'text' && e.text.startsWith('🐝 Swarm 公告板更新')).map(e => e.text))
        .toEqual([
          '🐝 Swarm 公告板更新（#5，活跃 1/2）',
          '🐝 Swarm 公告板更新（#7，活跃 1/2）',
        ]);

      // Killing swarm workers stops tracking and prevents further heartbeats.
      appendFileSync(mainLog, jsonl([
        {
          step_index: 6, source: 'MODEL', type: 'PLANNER_RESPONSE',
          tool_calls: [
            { id: 'sw-k1', name: 'swarm', args: { action: 'kill', name: 'billing-auditor' } },
            { id: 'sw-k2', name: 'swarm', args: { action: 'kill', name: 'mc-verifier' } },
          ],
        },
        { step_index: 7, source: 'MODEL', type: 'GENERIC', content: '{"status":"killed","name":"billing-auditor"}' },
        { step_index: 8, source: 'MODEL', type: 'GENERIC', content: '{"status":"killed","name":"mc-verifier"}' },
      ]));
      await vi.advanceTimersByTimeAsync(150);
      const countAfterKill = received.filter(e => e.kind === 'text').length;
      await vi.advanceTimersByTimeAsync(3_000);
      expect(received.filter(e => e.kind === 'text').length).toBe(countAfterKill);
    });

    it('syncs swarm member state from a status response', async () => {
      vi.useFakeTimers();
      const mainCid = 'main-swarm-status';
      const worker = 'swarm-status-worker';
      const mainLog = createConvLog(tmpDir, mainCid);
      createConvLog(tmpDir, worker);

      const received: AntigravityCotEntry[] = [];
      startAntigravityCot(mainCid, entries => received.push(...entries), {
        brainDir: tmpDir,
        mode: 'fresh',
        pollIntervalMs: 100,
        childInitialDelayMs: 100,
        childSummaryIntervalMs: 500,
        childHeartbeatIntervalMs: 1_000,
      });

      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'audit' },
        {
          step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE',
          tool_calls: [{ id: 'sw-add', name: 'swarm', args: { action: 'add', name: 'auditor' } }],
        },
        {
          step_index: 2, source: 'MODEL', type: 'GENERIC',
          content: `{"status":"added","name":"auditor","conversation_id":"${worker}"}`,
        },
        {
          step_index: 3, source: 'MODEL', type: 'GENERIC',
          content: '{"status":"ok","members":[{"name":"auditor","state":"killed"}]}',
        },
      ]));
      await vi.advanceTimersByTimeAsync(300);
      const countAfterStatus = received.filter(e => e.kind === 'text').length;
      expect(countAfterStatus).toBe(0);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(received.filter(e => e.kind === 'text')).toHaveLength(countAfterStatus);
    });

    it('stops tracking a child when compact-encoded kill arguments are parsed', async () => {
      vi.useFakeTimers();
      const mainCid = 'main-encoded-kill';
      const childCid = 'sub-encoded-kill';
      const mainLog = createConvLog(tmpDir, mainCid);
      const childLog = createConvLog(tmpDir, childCid);

      const received: AntigravityCotEntry[] = [];
      startAntigravityCot(mainCid, entries => received.push(...entries), {
        brainDir: tmpDir,
        mode: 'fresh',
        pollIntervalMs: 100,
        childInitialDelayMs: 100,
        childSummaryIntervalMs: 500,
        childHeartbeatIntervalMs: 1_000,
      });

      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'run work' },
        {
          step_index: 1, source: 'MODEL', type: 'GENERIC',
          content: `Created the following subagent:\n{"conversationId":"${childCid}"}`,
        },
      ]));
      await vi.advanceTimersByTimeAsync(150);

      appendFileSync(childLog, jsonl([
        {
          step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'run_command', args: { toolSummary: '查询数据' } }],
        },
      ]));
      await vi.advanceTimersByTimeAsync(200);
      expect(received.some(e => e.kind === 'text' && e.text.includes('查询数据'))).toBe(true);

      appendFileSync(mainLog, jsonl([
        {
          step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE',
          tool_calls: [{
            id: 'kill-1', name: 'manage_subagents',
            args: { Action: '"kill"', ConversationIds: JSON.stringify([childCid]) },
          }],
        },
      ]));
      await vi.advanceTimersByTimeAsync(150);
      const countAfterKill = received.filter(e => e.kind === 'text').length;
      await vi.advanceTimersByTimeAsync(2_000);
      expect(received.filter(e => e.kind === 'text').length).toBe(countAfterKill);
    });

    it('stops all tracked subagents when manage_subagents kill_all succeeds', async () => {
      vi.useFakeTimers();
      const mainCid = 'main-kill-all';
      const childCid = 'sub-kill-all';
      const mainLog = createConvLog(tmpDir, mainCid);
      const childLog = createConvLog(tmpDir, childCid);

      const received: AntigravityCotEntry[] = [];
      startAntigravityCot(mainCid, entries => received.push(...entries), {
        brainDir: tmpDir,
        mode: 'fresh',
        pollIntervalMs: 100,
        childInitialDelayMs: 100,
        childSummaryIntervalMs: 500,
        childHeartbeatIntervalMs: 1_000,
      });

      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'run work' },
        {
          step_index: 1, source: 'MODEL', type: 'GENERIC',
          content: `Created the following subagent:\n{"conversationId":"${childCid}"}`,
        },
        {
          step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE',
          tool_calls: [{ id: 'kill-all', name: 'manage_subagents', args: { Action: 'kill_all' } }],
        },
        { step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'all stopped' },
      ]));
      appendFileSync(childLog, jsonl([
        {
          step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'run_command', args: { toolSummary: '查询数据' } }],
        },
      ]));
      await vi.advanceTimersByTimeAsync(300);
      const countAfterKill = received.filter(e => e.kind === 'text').length;
      expect(countAfterKill).toBe(0);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(received.filter(e => e.kind === 'text')).toHaveLength(countAfterKill);
    });

    it('stops all subagents and reports a milestone on a server-restart notice', async () => {
      vi.useFakeTimers();
      const mainCid = 'main-restart';
      const childCid = 'sub-restart';
      const mainLog = createConvLog(tmpDir, mainCid);
      createConvLog(tmpDir, childCid);

      const received: AntigravityCotEntry[] = [];
      startAntigravityCot(mainCid, entries => received.push(...entries), {
        brainDir: tmpDir,
        mode: 'fresh',
        pollIntervalMs: 100,
        childInitialDelayMs: 100,
        childSummaryIntervalMs: 500,
        childHeartbeatIntervalMs: 1_000,
      });

      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'run work' },
        {
          step_index: 1, source: 'MODEL', type: 'GENERIC',
          content: `Created the following subagent:\n{"conversationId":"${childCid}"}`,
        },
        {
          step_index: 2, source: 'SYSTEM', type: 'SYSTEM_MESSAGE',
          content: '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-30T02:02:00Z sender=system content=[Notice] All your subagents and background tasks have been stopped due to server restart.\n</SYSTEM_MESSAGE>',
        },
      ]));
      await vi.advanceTimersByTimeAsync(200);

      const texts = received.filter(e => e.kind === 'text').map(e => e.text);
      expect(texts).toContain('⚠️ 后台子代理已因服务重启中止');
      const count = texts.length;
      await vi.advanceTimersByTimeAsync(2_000);
      expect(received.filter(e => e.kind === 'text')).toHaveLength(count);
    });

    it('restores active subagents across restart without replaying historical child lines', async () => {
      vi.useFakeTimers();
      const mainCid = 'main-restore-sub';
      const childCid = 'sub-restore-111';
      const mainLog = createConvLog(tmpDir, mainCid);
      const childLog = createConvLog(tmpDir, childCid);

      // Historical parent turn already spawned a running subagent; child already ran step 1.
      writeFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'run work', created_at: '2026-12-30T02:00:00Z' },
        {
          step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE',
          tool_calls: [{ id: 'sub-1', name: 'invoke_subagent', args: { Role: '历史恢复子代理', TypeName: 'research' } }],
        },
        {
          step_index: 2, source: 'MODEL', type: 'GENERIC',
          content: `Created the following subagent:\n{"conversationId":"${childCid}"}`,
        },
        {
          step_index: 3, source: 'SYSTEM', type: 'USER_INPUT',
          content: '<SYSTEM_MESSAGE>\n[Message] sender=system content=background notice\n</SYSTEM_MESSAGE>',
        },
      ]));
      writeFileSync(childLog, jsonl([
        {
          step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'run_command', args: { toolSummary: '历史步骤不应重放' } }],
        },
      ]));

      const received: AntigravityCotEntry[] = [];
      const turnInputs: Array<{ text: string; timestampMs: number } | undefined> = [];
      startAntigravityCot(mainCid, (entries, turnInput) => {
        received.push(...entries);
        turnInputs.push(turnInput);
      }, {
        brainDir: tmpDir,
        mode: 'baseline-existing',
        pollIntervalMs: 100,
        childInitialDelayMs: 200,
        childSummaryIntervalMs: 500,
        childHeartbeatIntervalMs: 5_000,
      });

      await vi.advanceTimersByTimeAsync(400);
      expect(received).toEqual([]);

      // New step written after restart IS emitted.
      appendFileSync(childLog, jsonl([
        {
          step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'run_command', args: { toolSummary: '恢复后的新步骤' } }],
        },
      ]));
      await vi.advanceTimersByTimeAsync(300);
      expect(received).toEqual([
        { kind: 'text', text: '🔹 [历史恢复子代理] 执行命令 · 恢复后的新步骤（第 1 步）' },
      ]);
      expect(turnInputs.at(-1)).toEqual({
        text: 'run work',
        timestampMs: Date.parse('2026-12-30T02:00:00Z'),
      });
    });

    it('reactivates a reported subagent when send_message dispatches follow-up work', async () => {
      vi.useFakeTimers();
      const mainCid = 'main-reactivate-sub';
      const childCid = 'sub-reactivate-111';
      const mainLog = createConvLog(tmpDir, mainCid);
      const childLog = createConvLog(tmpDir, childCid);

      const received: AntigravityCotEntry[] = [];
      startAntigravityCot(mainCid, entries => received.push(...entries), {
        brainDir: tmpDir,
        mode: 'fresh',
        pollIntervalMs: 100,
        childInitialDelayMs: 200,
        childSummaryIntervalMs: 500,
        childHeartbeatIntervalMs: 5_000,
      });

      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'start review' },
        {
          step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE',
          tool_calls: [{ id: 'sub-1', name: 'invoke_subagent', args: { Role: '视觉验收官', TypeName: 'research' } }],
        },
        { step_index: 2, source: 'MODEL', type: 'GENERIC', content: `Created the following subagent:\n{"conversationId":"${childCid}"}` },
        {
          step_index: 3, source: 'SYSTEM', type: 'SYSTEM_MESSAGE',
          content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-30T02:01:00Z sender=${childCid} priority=MESSAGE_PRIORITY_HIGH content=round1 done\n</SYSTEM_MESSAGE>`,
        },
      ]));
      await vi.advanceTimersByTimeAsync(150);
      expect(received.filter(e => e.kind === 'text').map(e => e.text)).toContain('✅ 子代理「视觉验收官」已回报');

      // Follow-up send_message reactivates the child.
      appendFileSync(mainLog, jsonl([
        {
          step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE',
          tool_calls: [{ id: 'sm-1', name: 'send_message', args: { Recipient: childCid, Message: '再复核一遍' } }],
        },
      ]));
      await vi.advanceTimersByTimeAsync(150);
      appendFileSync(childLog, jsonl([
        {
          step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'read_file', args: { Path: '/tmp/page2.png' } }],
        },
      ]));
      await vi.advanceTimersByTimeAsync(300);
      expect(received.filter(e => e.kind === 'text').map(e => e.text)).toContain(
        '🔹 [视觉验收官] 读取文件 · page2.png（第 1 步）',
      );
    });

    it('keeps child attribution to its launch turn after a later explicit input', async () => {
      vi.useFakeTimers();
      const mainCid = 'main-cross-turn-attr';
      const childCid = 'child-cross-turn-attr';
      const mainLog = createConvLog(tmpDir, mainCid);
      const childLog = createConvLog(tmpDir, childCid);

      const received: AntigravityCotEntry[] = [];
      const calls: Array<{ entries: AntigravityCotEntry[]; turnInput?: AntigravityCotTurnInput }> = [];
      startAntigravityCot(mainCid, (entries, turnInput) => {
        received.push(...entries);
        calls.push({ entries, turnInput });
      }, {
        brainDir: tmpDir,
        mode: 'fresh',
        pollIntervalMs: 100,
        childInitialDelayMs: 100,
        childSummaryIntervalMs: 500,
        childHeartbeatIntervalMs: 1_000,
      });

      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'lark turn A', created_at: '2026-12-30T02:00:00Z' },
        {
          step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE',
          tool_calls: [{ id: 'sub-a', name: 'invoke_subagent', args: { Role: '跨回合子代理' } }],
        },
        {
          step_index: 2, source: 'MODEL', type: 'GENERIC',
          content: `Created the following subagent:\n{"conversationId":"${childCid}"}`,
        },
      ]));
      await vi.advanceTimersByTimeAsync(200);

      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'local turn B', created_at: '2026-12-30T02:01:00Z' },
      ]));
      await vi.advanceTimersByTimeAsync(150);
      appendFileSync(childLog, jsonl([
        {
          step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'read_file', args: { Path: '/tmp/result.txt' } }],
        },
      ]));
      await vi.advanceTimersByTimeAsync(400);

      const progressCall = calls.find(call => call.entries.some(
        e => e.kind === 'text' && e.text.includes('读取文件'),
      ));
      expect(progressCall?.turnInput).toMatchObject({ text: 'lark turn A' });

      appendFileSync(mainLog, jsonl([
        {
          step_index: 3, source: 'SYSTEM', type: 'SYSTEM_MESSAGE',
          content: `<SYSTEM_MESSAGE>\n[Message] sender=${childCid} content=done\n</SYSTEM_MESSAGE>`,
        },
      ]));
      await vi.advanceTimersByTimeAsync(150);
      const reportCall = calls.find(call => call.entries.some(
        e => e.kind === 'text' && e.text.includes('已回报'),
      ));
      expect(reportCall?.turnInput).toMatchObject({ text: 'lark turn A' });
    });

    it('restores running children from an earlier turn and keeps their launch attribution', async () => {
      vi.useFakeTimers();
      const mainCid = 'main-restore-cross-turn';
      const childCid = 'child-restore-cross-turn';
      const mainLog = createConvLog(tmpDir, mainCid);
      const childLog = createConvLog(tmpDir, childCid);

      writeFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'lark turn A', created_at: '2026-12-30T02:00:00Z' },
        {
          step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE',
          tool_calls: [{ id: 'sub-a', name: 'invoke_subagent', args: { Role: '旧回合子代理' } }],
        },
        {
          step_index: 2, source: 'MODEL', type: 'GENERIC',
          content: `Created the following subagent:\n{"conversationId":"${childCid}"}`,
        },
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'unrelated turn B', created_at: '2026-12-30T02:01:00Z' },
      ]));

      const calls: Array<{ entries: AntigravityCotEntry[]; turnInput?: AntigravityCotTurnInput }> = [];
      startAntigravityCot(mainCid, (entries, turnInput) => {
        calls.push({ entries, turnInput });
      }, {
        brainDir: tmpDir,
        mode: 'baseline-existing',
        pollIntervalMs: 100,
        childInitialDelayMs: 100,
        childSummaryIntervalMs: 500,
        childHeartbeatIntervalMs: 5_000,
      });
      await vi.advanceTimersByTimeAsync(300);

      appendFileSync(childLog, jsonl([
        {
          step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'read_file', args: { Path: '/tmp/late.txt' } }],
        },
      ]));
      await vi.advanceTimersByTimeAsync(400);
      const progressCall = calls.find(call => call.entries.some(
        e => e.kind === 'text' && e.text.includes('late.txt'),
      ));
      expect(progressCall).toBeDefined();
      expect(progressCall?.turnInput).toMatchObject({ text: 'lark turn A' });
    });

    it('baselines child transcripts at a complete line so a completed EOF half-line is not lost', async () => {
      vi.useFakeTimers();
      const mainCid = 'main-half-line';
      const childCid = 'child-half-line';
      const mainLog = createConvLog(tmpDir, mainCid);
      const childLog = createConvLog(tmpDir, childCid);

      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'run' },
        {
          step_index: 1, source: 'MODEL', type: 'GENERIC',
          content: `Created the following subagent:\n{"conversationId":"${childCid}"}`,
        },
      ]));

      const completeLine = jsonl([{
        step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'run_command', args: { toolSummary: '历史步骤' } }],
      }]);
      const pendingRecord = JSON.stringify({
        step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'run_command', args: { toolSummary: '补齐后的新步骤' } }],
      });
      const cut = Math.floor(pendingRecord.length / 2);
      writeFileSync(childLog, `${completeLine}${pendingRecord.slice(0, cut)}`);

      const received: AntigravityCotEntry[] = [];
      startAntigravityCot(mainCid, entries => received.push(...entries), {
        brainDir: tmpDir,
        mode: 'baseline-existing',
        pollIntervalMs: 100,
        childInitialDelayMs: 100,
        childSummaryIntervalMs: 500,
        childHeartbeatIntervalMs: 5_000,
      });
      await vi.advanceTimersByTimeAsync(300);
      expect(received.filter(e => e.kind === 'text')).toEqual([]);

      appendFileSync(childLog, `${pendingRecord.slice(cut)}\n`);
      await vi.advanceTimersByTimeAsync(400);
      expect(received.filter(e => e.kind === 'text').map(e => e.text))
        .toContain('🔹 [子代理] 执行命令 · 补齐后的新步骤（第 1 步）');
    });

    it('does not register a child from an ERROR creation receipt', async () => {
      vi.useFakeTimers();
      const mainCid = 'main-error-launch';
      const childCid = 'child-error-launch';
      const mainLog = createConvLog(tmpDir, mainCid);
      createConvLog(tmpDir, childCid);

      const received: AntigravityCotEntry[] = [];
      startAntigravityCot(mainCid, entries => received.push(...entries), {
        brainDir: tmpDir,
        mode: 'fresh',
        pollIntervalMs: 100,
        childInitialDelayMs: 100,
        childSummaryIntervalMs: 500,
        childHeartbeatIntervalMs: 500,
      });
      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'run' },
        {
          step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'invoke_subagent', args: { Role: 'failed role' } }],
        },
        {
          step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'ERROR',
          content: `Created the following subagent:\n{"conversationId":"${childCid}"}`,
        },
      ]));
      await vi.advanceTimersByTimeAsync(2_000);
      expect(received.filter(e => e.kind === 'text')).toEqual([]);
    });

    it('handles function-call encoding for manage_subagents kill', async () => {
      vi.useFakeTimers();
      const mainCid = 'main-function-kill';
      const childCid = 'child-function-kill';
      const mainLog = createConvLog(tmpDir, mainCid);
      createConvLog(tmpDir, childCid);

      const received: AntigravityCotEntry[] = [];
      startAntigravityCot(mainCid, entries => received.push(...entries), {
        brainDir: tmpDir,
        mode: 'fresh',
        pollIntervalMs: 100,
        childInitialDelayMs: 100,
        childSummaryIntervalMs: 500,
        childHeartbeatIntervalMs: 500,
      });
      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'run' },
        {
          step_index: 1, source: 'MODEL', type: 'GENERIC',
          content: `Created the following subagent:\n{"conversationId":"${childCid}"}`,
        },
      ]));
      await vi.advanceTimersByTimeAsync(150);
      appendFileSync(mainLog, jsonl([
        {
          step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE',
          tool_calls: [{
            function: {
              name: 'manage_subagents',
              arguments: JSON.stringify({ Action: 'kill', ConversationIds: [childCid] }),
            },
          }],
        },
      ]));
      await vi.advanceTimersByTimeAsync(200);
      const countAfterKill = received.filter(e => e.kind === 'text').length;
      await vi.advanceTimersByTimeAsync(2_000);
      expect(received.filter(e => e.kind === 'text')).toHaveLength(countAfterKill);
    });

    it('matches truncated Swarm display labels with the canonical full name', async () => {
      vi.useFakeTimers();
      const mainCid = 'main-long-swarm-name';
      const workerCid = 'swarm-long-worker-id';
      const longName = 'swarm-worker-with-a-name-that-is-definitely-long';
      const mainLog = createConvLog(tmpDir, mainCid);
      createConvLog(tmpDir, workerCid);

      const received: AntigravityCotEntry[] = [];
      startAntigravityCot(mainCid, entries => received.push(...entries), {
        brainDir: tmpDir,
        mode: 'fresh',
        pollIntervalMs: 100,
        childInitialDelayMs: 100,
        childSummaryIntervalMs: 500,
        childHeartbeatIntervalMs: 500,
      });
      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'audit' },
        {
          step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'swarm', args: { action: 'add', name: longName } }],
        },
        {
          step_index: 2, source: 'MODEL', type: 'GENERIC',
          content: JSON.stringify({ status: 'added', name: longName, conversation_id: workerCid }),
        },
        {
          step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'swarm', args: { action: 'kill', name: longName } }],
        },
        {
          step_index: 4, source: 'MODEL', type: 'GENERIC',
          content: JSON.stringify({ status: 'killed', name: longName }),
        },
      ]));
      await vi.advanceTimersByTimeAsync(300);
      const countAfterKill = received.filter(e => e.kind === 'text').length;
      await vi.advanceTimersByTimeAsync(2_000);
      expect(received.filter(e => e.kind === 'text')).toHaveLength(countAfterKill);
    });

    function startChildReader(
      cid: string,
      onEntries: Parameters<typeof startAntigravityCot>[1],
      mode: 'fresh' | 'baseline-existing' = 'fresh',
      heartbeatMs = 5_000,
    ): void {
      startAntigravityCot(cid, onEntries, {
        brainDir: tmpDir,
        mode,
        pollIntervalMs: 100,
        childInitialDelayMs: 100,
        childSummaryIntervalMs: 200,
        childHeartbeatIntervalMs: heartbeatMs,
        boardNotifyIntervalMs: 100,
      });
    }

    function launchRecord(role: string, step = 1) {
      return {
        step_index: step, source: 'MODEL', type: 'PLANNER_RESPONSE',
        tool_calls: [{ id: `launch-${step}`, name: 'invoke_subagent', args: { Role: role } }],
      };
    }

    function createdRecord(cid: string, status = 'DONE', step = 2) {
      return {
        step_index: step, source: 'MODEL', type: 'GENERIC', status,
        content: `Created the following subagent:\n{"conversationId":"${cid}"}`,
      };
    }

    function childToolStep(summary: string, step = 3) {
      return {
        step_index: step, source: 'MODEL', type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'run_command', args: { toolSummary: summary } }],
      };
    }

    it('re-reads a partial first child record completed after baseline', async () => {
      vi.useFakeTimers();
      const mainCid = 'main-first-half-line';
      const childCid = 'child-first-half-line';
      const mainLog = createConvLog(tmpDir, mainCid);
      const childLog = createConvLog(tmpDir, childCid);
      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'run' },
        createdRecord(childCid, 'DONE', 1),
      ]));
      const pendingRecord = JSON.stringify(childToolStep('首行半写后补齐', 2));
      const cut = Math.floor(pendingRecord.length / 2);
      writeFileSync(childLog, pendingRecord.slice(0, cut));

      const received: AntigravityCotEntry[] = [];
      startChildReader(mainCid, entries => received.push(...entries), 'baseline-existing');
      await vi.advanceTimersByTimeAsync(300);
      expect(received.filter(e => e.kind === 'text')).toEqual([]);
      appendFileSync(childLog, `${pendingRecord.slice(cut)}\n`);
      await vi.advanceTimersByTimeAsync(400);
      expect(received.filter(e => e.kind === 'text').map(e => e.text))
        .toContain('🔹 [子代理] 执行命令 · 首行半写后补齐（第 1 步）');
    });

    it('keeps pending launch attribution when its creation receipt crosses a user turn', async () => {
      vi.useFakeTimers();
      const mainCid = 'main-pending-cross-turn';
      const childCid = 'child-pending-cross-turn';
      const mainLog = createConvLog(tmpDir, mainCid);
      const childLog = createConvLog(tmpDir, childCid);
      const calls: Array<{ entries: readonly AntigravityCotEntry[]; turnInput?: AntigravityCotTurnInput }> = [];
      startChildReader(mainCid, (entries, turnInput) => calls.push({ entries, turnInput }));

      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'turn A' },
        launchRecord('原回合角色'),
      ]));
      await vi.advanceTimersByTimeAsync(150);
      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'local turn B' },
      ]));
      await vi.advanceTimersByTimeAsync(150);
      appendFileSync(mainLog, jsonl([createdRecord(childCid)]));
      appendFileSync(childLog, jsonl([childToolStep('晚到创建回执后的步骤')]));
      await vi.advanceTimersByTimeAsync(400);

      const progress = calls.find(call => call.entries.some(
        e => e.kind === 'text' && e.text.includes('晚到创建回执后的步骤'),
      ));
      expect(progress?.turnInput?.text).toBe('turn A');
      expect(progress?.entries[0]).toMatchObject({ kind: 'text', text: expect.stringContaining('[原回合角色]') });
    });

    it('keeps a waiting Swarm worker across a later user turn', async () => {
      vi.useFakeTimers();
      const mainCid = 'main-waiting-cross-turn';
      const workerCid = 'worker-waiting-cross-turn';
      const mainLog = createConvLog(tmpDir, mainCid);
      const childLog = createConvLog(tmpDir, workerCid);
      const received: AntigravityCotEntry[] = [];
      startChildReader(mainCid, entries => received.push(...entries));
      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'turn A' },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [
          { name: 'swarm', args: { action: 'add', name: 'waiting-worker' } },
        ] },
        { step_index: 2, source: 'MODEL', type: 'GENERIC',
          content: JSON.stringify({ status: 'added', name: 'waiting-worker', conversation_id: workerCid }) },
      ]));
      await vi.advanceTimersByTimeAsync(150);
      appendFileSync(childLog, jsonl([
        { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'waiting on board' },
      ]));
      await vi.advanceTimersByTimeAsync(150);
      appendFileSync(mainLog, jsonl([{ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'turn B' }]));
      await vi.advanceTimersByTimeAsync(150);
      appendFileSync(childLog, jsonl([childToolStep('公告板唤醒后的步骤', 4)]));
      await vi.advanceTimersByTimeAsync(400);
      expect(received.some(e => e.kind === 'text' && e.text.includes('公告板唤醒后的步骤'))).toBe(true);
    });

    it('does not pair a successful retry with a failed launch that returned plain error text', async () => {
      vi.useFakeTimers();
      const mainCid = 'main-failed-retry';
      const childCid = 'child-successful-retry';
      const mainLog = createConvLog(tmpDir, mainCid);
      const childLog = createConvLog(tmpDir, childCid);
      const received: AntigravityCotEntry[] = [];
      startChildReader(mainCid, entries => received.push(...entries));
      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'run' },
        launchRecord('失败角色', 1),
        { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'ERROR', content: 'permission denied' },
        launchRecord('成功角色', 3),
        createdRecord(childCid, 'DONE', 4),
      ]));
      appendFileSync(childLog, jsonl([childToolStep('成功重试步骤', 5)]));
      await vi.advanceTimersByTimeAsync(400);
      const summary = received.find(e => e.kind === 'text' && e.text.includes('成功重试步骤'));
      expect(summary).toMatchObject({ kind: 'text', text: expect.stringContaining('[成功角色]') });
    });

    it('ignores child lifecycle calls in a FAILED planner record', async () => {
      vi.useFakeTimers();
      const mainCid = 'main-failed-planner';
      const childCid = 'child-failed-planner';
      const mainLog = createConvLog(tmpDir, mainCid);
      const childLog = createConvLog(tmpDir, childCid);
      const received: AntigravityCotEntry[] = [];
      startChildReader(mainCid, entries => received.push(...entries), 'fresh', 500);
      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'run' },
        launchRecord('仍运行角色'), createdRecord(childCid),
      ]));
      await vi.advanceTimersByTimeAsync(150);
      received.length = 0;
      appendFileSync(mainLog, jsonl([{
        step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'FAILED',
        tool_calls: [{ name: 'manage_subagents', args: { Action: 'kill_all' } }],
      }]));
      await vi.advanceTimersByTimeAsync(800);
      expect(received.some(e => e.kind === 'text' && e.text.startsWith('⏳'))).toBe(true);
      appendFileSync(childLog, jsonl([childToolStep('失败planner后仍运行', 5)]));
      await vi.advanceTimersByTimeAsync(400);
      expect(received.some(e => e.kind === 'text' && e.text.includes('失败planner后仍运行'))).toBe(true);
    });

    it('restores a running child when its kill result fails', async () => {
      vi.useFakeTimers();
      const mainCid = 'main-failed-kill-result';
      const childCid = 'child-failed-kill-result';
      const mainLog = createConvLog(tmpDir, mainCid);
      const childLog = createConvLog(tmpDir, childCid);
      const received: AntigravityCotEntry[] = [];
      startChildReader(mainCid, entries => received.push(...entries), 'fresh', 500);
      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'run' },
        launchRecord('kill失败角色'), createdRecord(childCid),
      ]));
      await vi.advanceTimersByTimeAsync(150);
      received.length = 0;
      appendFileSync(mainLog, jsonl([
        { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [
          { name: 'manage_subagents', args: { Action: 'kill', ConversationIds: [childCid] } },
        ] },
        { step_index: 5, source: 'MODEL', type: 'GENERIC', status: 'FAILED', content: 'kill failed' },
      ]));
      await vi.advanceTimersByTimeAsync(800);
      expect(received.some(e => e.kind === 'text' && e.text.startsWith('⏳'))).toBe(true);
      appendFileSync(childLog, jsonl([childToolStep('失败kill后仍运行', 6)]));
      await vi.advanceTimersByTimeAsync(400);
      expect(received.some(e => e.kind === 'text' && e.text.includes('失败kill后仍运行'))).toBe(true);
    });

    it('restores a reported child when follow-up send_message fails', async () => {
      vi.useFakeTimers();
      const mainCid = 'main-failed-send-result';
      const childCid = 'child-failed-send-result';
      const mainLog = createConvLog(tmpDir, mainCid);
      createConvLog(tmpDir, childCid);
      const received: AntigravityCotEntry[] = [];
      startChildReader(mainCid, entries => received.push(...entries), 'fresh', 500);
      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'run' },
        launchRecord('已回报角色'), createdRecord(childCid),
        { step_index: 3, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content:
          `<SYSTEM_MESSAGE>\n[Message] sender=${childCid} content=done\n</SYSTEM_MESSAGE>` },
      ]));
      await vi.advanceTimersByTimeAsync(150);
      received.length = 0;
      appendFileSync(mainLog, jsonl([
        { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [
          { name: 'send_message', args: { Recipient: childCid, Message: 'retry' } },
        ] },
        { step_index: 5, source: 'MODEL', type: 'GENERIC', status: 'FAILED', content: 'send failed' },
      ]));
      await vi.advanceTimersByTimeAsync(800);
      expect(received.filter(e => e.kind === 'text' && e.text.startsWith('⏳'))).toEqual([]);
    });

    it('keeps the current turn budget independent from old-turn child output', async () => {
      vi.useFakeTimers();
      const mainCid = 'main-turn-budget';
      const oldChildCid = 'child-old-budget';
      const newChildCid = 'child-new-budget';
      const mainLog = createConvLog(tmpDir, mainCid);
      const oldChildLog = createConvLog(tmpDir, oldChildCid);
      const newChildLog = createConvLog(tmpDir, newChildCid);
      const received: AntigravityCotEntry[] = [];
      startChildReader(mainCid, entries => received.push(...entries));
      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'turn A' },
        launchRecord('旧回合角色'), createdRecord(oldChildCid),
      ]));
      await vi.advanceTimersByTimeAsync(150);
      appendFileSync(mainLog, jsonl([{ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'turn B' }]));
      await vi.advanceTimersByTimeAsync(150);

      let previousOldCount = -1;
      let stagnantPolls = 0;
      for (let i = 0; i < 300 && stagnantPolls < 3; i += 1) {
        appendFileSync(oldChildLog, jsonl([childToolStep(`旧回合步骤-${i}-${'x'.repeat(30)}`, 10 + i)]));
        await vi.advanceTimersByTimeAsync(250);
        const oldCount = received.filter(e => e.kind === 'text' && e.text.includes('旧回合步骤-')).length;
        stagnantPolls = oldCount === previousOldCount ? stagnantPolls + 1 : 0;
        previousOldCount = oldCount;
      }
      expect(stagnantPolls).toBeGreaterThanOrEqual(3);

      appendFileSync(mainLog, jsonl([launchRecord('新回合角色', 400), createdRecord(newChildCid, 'DONE', 401)]));
      appendFileSync(newChildLog, jsonl([childToolStep('新回合必须可见', 402)]));
      await vi.advanceTimersByTimeAsync(400);
      expect(received.some(e => e.kind === 'text' && e.text.includes('新回合必须可见'))).toBe(true);
    });

    it('delivers restart warnings to each affected originating turn', async () => {
      vi.useFakeTimers();
      const mainCid = 'main-restart-turns';
      const mainLog = createConvLog(tmpDir, mainCid);
      createConvLog(tmpDir, 'child-restart-a');
      createConvLog(tmpDir, 'child-restart-b');
      const calls: Array<{ entries: readonly AntigravityCotEntry[]; turnInput?: AntigravityCotTurnInput }> = [];
      startChildReader(mainCid, (entries, turnInput) => calls.push({ entries, turnInput }));
      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'restart A' },
        launchRecord('restart A'), createdRecord('child-restart-a'),
      ]));
      await vi.advanceTimersByTimeAsync(150);
      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'restart B' },
        launchRecord('restart B', 3), createdRecord('child-restart-b', 'DONE', 4),
        { step_index: 5, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content:
          '<SYSTEM_MESSAGE>\n[Message] sender=system content=[Notice] All your subagents and background tasks have been stopped due to server restart.\n</SYSTEM_MESSAGE>' },
      ]));
      await vi.advanceTimersByTimeAsync(300);
      const warningTurns = calls.filter(call => call.entries.some(e => e.kind === 'text' && e.text.startsWith('⚠️')))
        .map(call => call.turnInput?.text);
      expect(warningTurns).toEqual(['restart A', 'restart B']);
    });

    it('delivers board milestones to each affected originating turn', async () => {
      vi.useFakeTimers();
      const mainCid = 'main-board-turns';
      const mainLog = createConvLog(tmpDir, mainCid);
      createConvLog(tmpDir, 'worker-board-a');
      createConvLog(tmpDir, 'worker-board-b');
      const calls: Array<{ entries: readonly AntigravityCotEntry[]; turnInput?: AntigravityCotTurnInput }> = [];
      startChildReader(mainCid, (entries, turnInput) => calls.push({ entries, turnInput }));
      const addWorker = (name: string, cid: string, step: number) => [
        { step_index: step, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [
          { name: 'swarm', args: { action: 'add', name } },
        ] },
        { step_index: step + 1, source: 'MODEL', type: 'GENERIC',
          content: JSON.stringify({ status: 'added', name, conversation_id: cid }) },
      ];
      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'board A' },
        ...addWorker('board-a', 'worker-board-a', 1),
      ]));
      await vi.advanceTimersByTimeAsync(150);
      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'board B' },
        ...addWorker('board-b', 'worker-board-b', 3),
        { step_index: 5, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content:
          '<SYSTEM_MESSAGE>\n[Message] sender=system content=[swarm] new board message #8\n</SYSTEM_MESSAGE>' },
      ]));
      await vi.advanceTimersByTimeAsync(300);
      const boardTurns = calls.filter(call => call.entries.some(e => e.kind === 'text' && e.text.startsWith('🐝')))
        .map(call => call.turnInput?.text);
      expect(boardTurns).toEqual(['board A', 'board B']);
    });

    it('does not stop a prefixed sibling on another worker killed receipt', async () => {
      vi.useFakeTimers();
      const mainCid = 'main-prefix-swarm';
      const mainLog = createConvLog(tmpDir, mainCid);
      createConvLog(tmpDir, 'worker-auditor');
      createConvLog(tmpDir, 'worker-auditor-helper');
      const received: AntigravityCotEntry[] = [];
      startChildReader(mainCid, entries => received.push(...entries), 'fresh', 500);
      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'run' },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [
          { name: 'swarm', args: { action: 'add', name: 'auditor' } },
          { name: 'swarm', args: { action: 'add', name: 'auditor-helper' } },
        ] },
        { step_index: 2, source: 'MODEL', type: 'GENERIC',
          content: JSON.stringify({ status: 'added', name: 'auditor', conversation_id: 'worker-auditor' }) },
        { step_index: 3, source: 'MODEL', type: 'GENERIC',
          content: JSON.stringify({ status: 'added', name: 'auditor-helper', conversation_id: 'worker-auditor-helper' }) },
      ]));
      await vi.advanceTimersByTimeAsync(150);
      received.length = 0;
      appendFileSync(mainLog, jsonl([
        { step_index: 4, source: 'MODEL', type: 'GENERIC', content: JSON.stringify({ status: 'killed', name: 'auditor' }) },
      ]));
      await vi.advanceTimersByTimeAsync(800);
      const heartbeats = received.filter(e => e.kind === 'text' && e.text.startsWith('⏳'));
      expect(heartbeats).toHaveLength(1);
      expect(heartbeats[0]).toMatchObject({ kind: 'text', text: expect.stringContaining('1 路 Swarm worker') });
      expect(heartbeats[0]).toMatchObject({ kind: 'text', text: expect.stringContaining('auditor-helper') });
    });

    it('settles a late failed invoke without poisoning the next turn launch', async () => {
      vi.useFakeTimers();
      const mainCid = 'main-late-invoke-failure';
      const childCid = 'child-late-invoke-failure';
      const mainLog = createConvLog(tmpDir, mainCid);
      const childLog = createConvLog(tmpDir, childCid);
      const calls: Array<{ entries: readonly AntigravityCotEntry[]; turnInput?: AntigravityCotTurnInput }> = [];
      startChildReader(mainCid, (entries, turnInput) => calls.push({ entries, turnInput }));
      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'turn A' }, launchRecord('role A'),
      ]));
      await vi.advanceTimersByTimeAsync(150);
      appendFileSync(mainLog, jsonl([{ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'turn B' }]));
      await vi.advanceTimersByTimeAsync(150);
      appendFileSync(mainLog, jsonl([
        { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'ERROR', content: 'late A permission denied' },
        launchRecord('role B', 3), createdRecord(childCid, 'DONE', 4),
      ]));
      appendFileSync(childLog, jsonl([childToolStep('B progress', 5)]));
      await vi.advanceTimersByTimeAsync(400);
      const progress = calls.find(call => call.entries.some(e => e.kind === 'text' && e.text.includes('B progress')));
      expect(progress?.turnInput?.text).toBe('turn B');
      expect(progress?.entries[0]).toMatchObject({ kind: 'text', text: expect.stringContaining('[role B]') });
    });

    it('settles an ordinary failed Swarm add before a later successful turn', async () => {
      vi.useFakeTimers();
      const mainCid = 'main-failed-swarm-add';
      const childCid = 'child-failed-swarm-add';
      const mainLog = createConvLog(tmpDir, mainCid);
      const childLog = createConvLog(tmpDir, childCid);
      const calls: Array<{ entries: readonly AntigravityCotEntry[]; turnInput?: AntigravityCotTurnInput }> = [];
      startChildReader(mainCid, (entries, turnInput) => calls.push({ entries, turnInput }));
      const add = (name: string, step: number, model: string) => ({
        step_index: step, source: 'MODEL', type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'swarm', args: { action: 'add', name, model } }],
      });
      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'swarm A' },
        add('failed-a', 1, 'model-a'),
        { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'ERROR', content: 'ordinary add failure' },
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'swarm B' },
        add('worker-b', 3, 'model-b'),
        { step_index: 4, source: 'MODEL', type: 'GENERIC',
          content: JSON.stringify({ status: 'added', name: 'worker-b', conversation_id: childCid }) },
      ]));
      appendFileSync(childLog, jsonl([childToolStep('swarm B progress', 5)]));
      await vi.advanceTimersByTimeAsync(400);
      const progress = calls.find(call => call.entries.some(e => e.kind === 'text' && e.text.includes('swarm B progress')));
      expect(progress?.turnInput?.text).toBe('swarm B');
    });

    it('keeps a surviving child visible when a late kill failure crosses a user turn', async () => {
      vi.useFakeTimers();
      const mainCid = 'main-late-kill-failure';
      const childCid = 'child-late-kill-failure';
      const mainLog = createConvLog(tmpDir, mainCid);
      const childLog = createConvLog(tmpDir, childCid);
      const received: AntigravityCotEntry[] = [];
      startChildReader(mainCid, entries => received.push(...entries));
      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'turn A' },
        launchRecord('survivor'), createdRecord(childCid),
        { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [
          { name: 'manage_subagents', args: { Action: 'kill', ConversationIds: [childCid] } },
        ] },
      ]));
      await vi.advanceTimersByTimeAsync(150);
      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'turn B' },
        { step_index: 5, source: 'MODEL', type: 'GENERIC', status: 'FAILED', content: 'late kill failed' },
      ]));
      appendFileSync(childLog, jsonl([childToolStep('survived late kill', 6)]));
      await vi.advanceTimersByTimeAsync(500);
      expect(received.some(e => e.kind === 'text' && e.text.includes('survived late kill'))).toBe(true);
    });

    it('lets real child activity reconcile a missing kill receipt', async () => {
      vi.useFakeTimers();
      const mainCid = 'main-missing-kill-receipt';
      const childCid = 'child-missing-kill-receipt';
      const mainLog = createConvLog(tmpDir, mainCid);
      const childLog = createConvLog(tmpDir, childCid);
      const received: AntigravityCotEntry[] = [];
      startChildReader(mainCid, entries => received.push(...entries));
      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'turn A' },
        launchRecord('survivor'), createdRecord(childCid),
        { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [
          { name: 'manage_subagents', args: { Action: 'kill', ConversationIds: [childCid] } },
        ] },
      ]));
      await vi.advanceTimersByTimeAsync(150);
      received.length = 0;
      appendFileSync(childLog, jsonl([childToolStep('missing kill activity', 4)]));
      await vi.advanceTimersByTimeAsync(600);
      expect(received.some(e => e.kind === 'text' && e.text.includes('missing kill activity'))).toBe(true);
    });

    it.each(['fresh', 'baseline-existing'] as const)(
      'does not create a phantom running child after failed send_message (%s)',
      async mode => {
        vi.useFakeTimers();
        const mainCid = `main-failed-send-${mode}`;
        const childCid = `child-failed-send-${mode}`;
        const mainLog = createConvLog(tmpDir, mainCid);
        createConvLog(tmpDir, childCid);
        const received: AntigravityCotEntry[] = [];
        const records = [
          { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'turn A' },
          launchRecord('reported child'), createdRecord(childCid),
          { step_index: 3, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content:
            `<SYSTEM_MESSAGE>\n[Message] sender=${childCid} content=done\n</SYSTEM_MESSAGE>` },
          { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [
            { name: 'send_message', args: { Recipient: childCid, Message: 'retry' } },
          ] },
          { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'turn B' },
          { step_index: 6, source: 'MODEL', type: 'GENERIC', status: 'FAILED', content: 'late send failed' },
        ];
        if (mode === 'baseline-existing') writeFileSync(mainLog, jsonl(records));
        startChildReader(mainCid, entries => received.push(...entries), mode, 500);
        if (mode === 'fresh') appendFileSync(mainLog, jsonl(records));
        await vi.advanceTimersByTimeAsync(1_000);
        expect(received.filter(e => e.kind === 'text' && e.text.startsWith('⏳'))).toEqual([]);
      },
    );

    it('keeps an expired launch tombstone instead of adopting the current turn', async () => {
      vi.useFakeTimers();
      const mainCid = 'main-expired-pending';
      const childCid = 'child-expired-pending';
      const mainLog = createConvLog(tmpDir, mainCid);
      const childLog = createConvLog(tmpDir, childCid);
      const calls: Array<{ entries: readonly AntigravityCotEntry[]; turnInput?: AntigravityCotTurnInput }> = [];
      startChildReader(mainCid, (entries, turnInput) => calls.push({ entries, turnInput }));
      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'expired turn A' }, launchRecord('expired role A'),
      ]));
      await vi.advanceTimersByTimeAsync(31 * 60_000);
      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'current turn B' }, createdRecord(childCid),
      ]));
      appendFileSync(childLog, jsonl([childToolStep('late expired progress', 3)]));
      await vi.advanceTimersByTimeAsync(400);
      const progress = calls.find(call => call.entries.some(e => e.kind === 'text' && e.text.includes('late expired progress')));
      expect(progress?.turnInput?.text).toBe('expired turn A');
      expect(progress?.entries[0]).toMatchObject({ kind: 'text', text: expect.stringContaining('[expired role A]') });
    });

    it('does not let an exhausted old-turn due update starve a new turn heartbeat', async () => {
      vi.useFakeTimers();
      const mainCid = 'main-heartbeat-starvation';
      const oldChildCid = 'child-old-heartbeat';
      const newChildCid = 'child-new-heartbeat';
      const mainLog = createConvLog(tmpDir, mainCid);
      const oldChildLog = createConvLog(tmpDir, oldChildCid);
      createConvLog(tmpDir, newChildCid);
      const calls: Array<{ entries: readonly AntigravityCotEntry[]; turnInput?: AntigravityCotTurnInput }> = [];
      startChildReader(mainCid, (entries, turnInput) => calls.push({ entries, turnInput }), 'fresh', 400);
      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'old turn' },
        launchRecord('old child'), createdRecord(oldChildCid),
      ]));
      await vi.advanceTimersByTimeAsync(150);
      let previousOldCount = -1;
      let stagnantPolls = 0;
      for (let i = 0; i < 300 && stagnantPolls < 3; i += 1) {
        appendFileSync(oldChildLog, jsonl([childToolStep(`old-heartbeat-step-${i}-${'x'.repeat(30)}`, 10 + i)]));
        await vi.advanceTimersByTimeAsync(250);
        const oldCount = calls.filter(call => call.entries.some(
          e => e.kind === 'text' && e.text.includes('old-heartbeat-step-'),
        )).length;
        stagnantPolls = oldCount === previousOldCount ? stagnantPolls + 1 : 0;
        previousOldCount = oldCount;
      }
      expect(stagnantPolls).toBeGreaterThanOrEqual(3);
      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'new heartbeat turn' },
        launchRecord('new heartbeat child', 400), createdRecord(newChildCid, 'DONE', 401),
      ]));
      appendFileSync(oldChildLog, jsonl([childToolStep('old still due', 402)]));
      await vi.advanceTimersByTimeAsync(1_000);
      const newHeartbeats = calls.filter(call => call.turnInput?.text === 'new heartbeat turn'
        && call.entries.some(e => e.kind === 'text' && e.text.startsWith('⏳')));
      expect(newHeartbeats.length).toBeGreaterThan(0);
    });

    it('baselines a greater-than-64KiB first partial child record', async () => {
      vi.useFakeTimers();
      const mainCid = 'main-long-first-eof';
      const childCid = 'child-long-first-eof';
      const mainLog = createConvLog(tmpDir, mainCid);
      const childLog = createConvLog(tmpDir, childCid);
      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'run' }, createdRecord(childCid, 'DONE', 1),
      ]));
      const pendingRecord = JSON.stringify({
        ...childToolStep('long first EOF completed', 2),
        thinking: 'x'.repeat(70 * 1024),
      });
      const cut = Math.floor(pendingRecord.length / 2);
      writeFileSync(childLog, pendingRecord.slice(0, cut));
      const received: AntigravityCotEntry[] = [];
      startChildReader(mainCid, entries => received.push(...entries), 'baseline-existing');
      await vi.advanceTimersByTimeAsync(300);
      expect(received.filter(e => e.kind === 'text')).toEqual([]);
      appendFileSync(childLog, `${pendingRecord.slice(cut)}\n`);
      await vi.advanceTimersByTimeAsync(400);
      expect(received.filter(e => e.kind === 'text' && e.text.includes('long first EOF completed'))).toHaveLength(1);
    });

    it('keeps status.members matching exact for prefixed Swarm worker names', async () => {
      vi.useFakeTimers();
      const mainCid = 'main-prefix-swarm-status';
      const mainLog = createConvLog(tmpDir, mainCid);
      createConvLog(tmpDir, 'worker-status-auditor');
      createConvLog(tmpDir, 'worker-status-auditor-helper');
      const received: AntigravityCotEntry[] = [];
      startChildReader(mainCid, entries => received.push(...entries), 'fresh', 500);
      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'run' },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [
          { name: 'swarm', args: { action: 'add', name: 'auditor' } },
          { name: 'swarm', args: { action: 'add', name: 'auditor-helper' } },
        ] },
        { step_index: 2, source: 'MODEL', type: 'GENERIC',
          content: JSON.stringify({ status: 'added', name: 'auditor', conversation_id: 'worker-status-auditor' }) },
        { step_index: 3, source: 'MODEL', type: 'GENERIC',
          content: JSON.stringify({ status: 'added', name: 'auditor-helper', conversation_id: 'worker-status-auditor-helper' }) },
        { step_index: 4, source: 'MODEL', type: 'GENERIC', content: JSON.stringify({ members: [
          { name: 'auditor', state: 'killed' },
        ] }) },
      ]));
      await vi.advanceTimersByTimeAsync(800);
      const heartbeats = received.filter(e => e.kind === 'text' && e.text.startsWith('⏳'));
      expect(heartbeats).toHaveLength(1);
      expect(heartbeats[0]).toMatchObject({ kind: 'text', text: expect.stringContaining('auditor-helper') });
    });

    it.each(['fresh', 'baseline-existing'] as const)(
      'does not queue an unexecuted FAILED planner ahead of a real Created (%s)',
      async mode => {
        vi.useFakeTimers();
        const mainCid = `main-failed-planner-no-result-${mode}`;
        const childCid = `child-failed-planner-no-result-${mode}`;
        const mainLog = createConvLog(tmpDir, mainCid);
        const childLog = createConvLog(tmpDir, childCid);
        const received: AntigravityCotEntry[] = [];
        const records = [
          { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'run' },
          { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'FAILED', tool_calls: [
            { name: 'invoke_subagent', args: { Role: 'not executed' } },
          ] },
          launchRecord('successful after failed planner', 2), createdRecord(childCid, 'DONE', 3),
        ];
        if (mode === 'baseline-existing') writeFileSync(mainLog, jsonl(records));
        startChildReader(mainCid, entries => received.push(...entries), mode);
        if (mode === 'fresh') appendFileSync(mainLog, jsonl(records));
        appendFileSync(childLog, jsonl([childToolStep('success after failed planner', 4)]));
        await vi.advanceTimersByTimeAsync(400);
        expect(received.some(e => e.kind === 'text' && e.text.includes('success after failed planner'))).toBe(true);
      },
    );

    it('matches Created to its launch across an unrelated pending tool result', async () => {
      vi.useFakeTimers();
      const mainCid = 'main-out-of-order-mixed';
      const childCid = 'child-out-of-order-mixed';
      const mainLog = createConvLog(tmpDir, mainCid);
      const childLog = createConvLog(tmpDir, childCid);
      const received: AntigravityCotEntry[] = [];
      startChildReader(mainCid, entries => received.push(...entries));
      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'run' },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [
          { id: 'slow-command', name: 'run_command', args: { CommandLine: 'sleep 10' } },
          { id: 'fast-launch', name: 'invoke_subagent', args: { Role: 'fast launch role' } },
        ] },
        createdRecord(childCid, 'DONE', 2),
        { step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'slow command done' },
      ]));
      appendFileSync(childLog, jsonl([childToolStep('out of order launch progress', 4)]));
      await vi.advanceTimersByTimeAsync(400);
      expect(received.some(e => e.kind === 'text' && e.text.includes('[fast launch role]')
        && e.text.includes('out of order launch progress'))).toBe(true);
    });

    it.each(['fresh', 'baseline-existing'] as const)(
      'keeps the second send activation when the first send fails (%s)',
      async mode => {
        vi.useFakeTimers();
        const mainCid = `main-double-send-${mode}`;
        const childCid = `child-double-send-${mode}`;
        const mainLog = createConvLog(tmpDir, mainCid);
        const childLog = createConvLog(tmpDir, childCid);
        const received: AntigravityCotEntry[] = [];
        const records = [
          { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'turn A' },
          launchRecord('double send child'), createdRecord(childCid),
          { step_index: 3, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content:
            `<SYSTEM_MESSAGE>\n[Message] sender=${childCid} content=done\n</SYSTEM_MESSAGE>` },
          { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [
            { id: 'send-1', name: 'send_message', args: { Recipient: childCid, Message: 'first' } },
            { id: 'send-2', name: 'send_message', args: { Recipient: childCid, Message: 'second' } },
          ] },
          { step_index: 5, source: 'MODEL', type: 'GENERIC', status: 'FAILED', content: 'first send failed' },
          { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'turn B' },
          { step_index: 6, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'second send accepted' },
        ];
        if (mode === 'baseline-existing') writeFileSync(mainLog, jsonl(records));
        startChildReader(mainCid, entries => received.push(...entries), mode);
        if (mode === 'fresh') appendFileSync(mainLog, jsonl(records));
        appendFileSync(childLog, jsonl([childToolStep('second send progress', 7)]));
        await vi.advanceTimersByTimeAsync(400);
        expect(received.some(e => e.kind === 'text' && e.text.includes('second send progress'))).toBe(true);
      },
    );

    it('fails closed when expired and active launches are ambiguous', async () => {
      vi.useFakeTimers();
      const mainCid = 'main-expired-then-new-launch';
      const childCid = 'child-expired-then-new-launch';
      const mainLog = createConvLog(tmpDir, mainCid);
      const childLog = createConvLog(tmpDir, childCid);
      const calls: Array<{ entries: readonly AntigravityCotEntry[]; turnInput?: AntigravityCotTurnInput }> = [];
      startChildReader(mainCid, (entries, turnInput) => calls.push({ entries, turnInput }));
      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'old turn A' }, launchRecord('old expired role A'),
      ]));
      await vi.advanceTimersByTimeAsync(31 * 60_000);
      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'new turn B' },
        launchRecord('new successful role B', 2), createdRecord(childCid, 'DONE', 3),
      ]));
      appendFileSync(childLog, jsonl([childToolStep('new launch after old expiry', 4)]));
      await vi.advanceTimersByTimeAsync(400);
      const progress = calls.find(call => call.entries.some(e => e.kind === 'text' && e.text.includes('new launch after old expiry')));
      expect(progress?.turnInput).toBeUndefined();
      expect(progress?.entries[0]).toMatchObject({ kind: 'text', text: expect.stringContaining('[子代理]') });
    });

    it('does not assign an old late Created to a newer pending launch', async () => {
      vi.useFakeTimers();
      const mainCid = 'main-expired-late-before-new-result';
      const childCid = 'child-expired-late-before-new-result';
      const mainLog = createConvLog(tmpDir, mainCid);
      const childLog = createConvLog(tmpDir, childCid);
      const calls: Array<{ entries: readonly AntigravityCotEntry[]; turnInput?: AntigravityCotTurnInput }> = [];
      startChildReader(mainCid, (entries, turnInput) => calls.push({ entries, turnInput }));
      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'expired original A' }, launchRecord('original expired role A'),
      ]));
      await vi.advanceTimersByTimeAsync(31 * 60_000);
      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'new still pending B' },
        launchRecord('new pending role B', 2), createdRecord(childCid, 'DONE', 3),
      ]));
      appendFileSync(childLog, jsonl([childToolStep('late original A progress', 4)]));
      await vi.advanceTimersByTimeAsync(400);
      const progress = calls.find(call => call.entries.some(e => e.kind === 'text' && e.text.includes('late original A progress')));
      expect(progress?.turnInput).toBeUndefined();
      expect(progress?.entries[0]).toMatchObject({ kind: 'text', text: expect.stringContaining('[子代理]') });
    });

    it('lets non-tool child output reconcile a missing kill receipt', async () => {
      vi.useFakeTimers();
      const mainCid = 'main-missing-kill-non-tool';
      const childCid = 'child-missing-kill-non-tool';
      const mainLog = createConvLog(tmpDir, mainCid);
      const childLog = createConvLog(tmpDir, childCid);
      const received: AntigravityCotEntry[] = [];
      startChildReader(mainCid, entries => received.push(...entries), 'fresh', 500);
      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'run' },
        launchRecord('non-tool survivor'), createdRecord(childCid),
        { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [
          { name: 'manage_subagents', args: { Action: 'kill', ConversationIds: [childCid] } },
        ] },
      ]));
      await vi.advanceTimersByTimeAsync(150);
      received.length = 0;
      appendFileSync(childLog, jsonl([
        { step_index: 4, source: 'MODEL', type: 'GENERIC', content: 'real non-tool output' },
      ]));
      await vi.advanceTimersByTimeAsync(800);
      expect(received.some(e => e.kind === 'text' && e.text.startsWith('⏳'))).toBe(true);
    });

    function restartNotice(step = 2) {
      return {
        step_index: step, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content:
          '<SYSTEM_MESSAGE>\n[Message] sender=system content=[Notice] All your subagents and background tasks have been stopped due to server restart.\n</SYSTEM_MESSAGE>',
      };
    }

    it.each(['fresh', 'baseline-existing'] as const)(
      'retires pending launches from the pre-restart generation (%s)',
      async mode => {
        vi.useFakeTimers();
        const mainCid = `main-restart-pending-launch-${mode}`;
        const childCid = `child-restart-pending-launch-${mode}`;
        const mainLog = createConvLog(tmpDir, mainCid);
        const childLog = createConvLog(tmpDir, childCid);
        const calls: Array<{ entries: readonly AntigravityCotEntry[]; turnInput?: AntigravityCotTurnInput }> = [];
        const records = [
          { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'old turn A' },
          launchRecord('old pending role A', 1),
          restartNotice(2),
          { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'new turn B' },
          launchRecord('new role B', 3), createdRecord(childCid, 'DONE', 4),
        ];
        if (mode === 'baseline-existing') writeFileSync(mainLog, jsonl(records));
        startChildReader(mainCid, (entries, turnInput) => calls.push({ entries, turnInput }), mode);
        if (mode === 'fresh') appendFileSync(mainLog, jsonl(records));
        appendFileSync(childLog, jsonl([childToolStep('new generation progress', 5)]));
        await vi.advanceTimersByTimeAsync(400);
        const progress = calls.find(call => call.entries.some(e => e.kind === 'text' && e.text.includes('new generation progress')));
        expect(progress?.turnInput).toBeUndefined();
        expect(progress?.entries[0]).toMatchObject({ kind: 'text', text: expect.stringContaining('[子代理]') });
        expect(progress?.entries[0]).not.toMatchObject({ kind: 'text', text: expect.stringContaining('old pending role A') });
      },
    );

    it('allows send_message success to reactivate a restart-stopped child', async () => {
      vi.useFakeTimers();
      const mainCid = 'main-restart-send-success';
      const childCid = 'child-restart-send-success';
      const mainLog = createConvLog(tmpDir, mainCid);
      const childLog = createConvLog(tmpDir, childCid);
      const received: AntigravityCotEntry[] = [];
      startChildReader(mainCid, entries => received.push(...entries));
      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'run' },
        launchRecord('restart survivor'), createdRecord(childCid), restartNotice(2),
        { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [
          { id: 'restart-send', name: 'send_message', args: { Recipient: childCid, Message: 'continue' } },
        ] },
        { step_index: 4, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'accepted' },
      ]));
      appendFileSync(childLog, jsonl([childToolStep('restart send progress', 5)]));
      await vi.advanceTimersByTimeAsync(400);
      expect(received.some(e => e.kind === 'text' && e.text.includes('restart send progress'))).toBe(true);
    });

    it('allows real child activity to reactivate after restart-stop send', async () => {
      vi.useFakeTimers();
      const mainCid = 'main-restart-send-activity';
      const childCid = 'child-restart-send-activity';
      const mainLog = createConvLog(tmpDir, mainCid);
      const childLog = createConvLog(tmpDir, childCid);
      const received: AntigravityCotEntry[] = [];
      startChildReader(mainCid, entries => received.push(...entries));
      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'run' },
        launchRecord('restart activity survivor'), createdRecord(childCid), restartNotice(2),
        { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [
          { id: 'restart-send-activity', name: 'send_message', args: { Recipient: childCid, Message: 'continue' } },
        ] },
      ]));
      appendFileSync(childLog, jsonl([childToolStep('restart activity progress', 4)]));
      await vi.advanceTimersByTimeAsync(400);
      expect(received.some(e => e.kind === 'text' && e.text.includes('restart activity progress'))).toBe(true);
    });

    it('keeps a restart-stopped child stopped when follow-up send fails', async () => {
      vi.useFakeTimers();
      const mainCid = 'main-restart-send-failure';
      const childCid = 'child-restart-send-failure';
      const mainLog = createConvLog(tmpDir, mainCid);
      createConvLog(tmpDir, childCid);
      const received: AntigravityCotEntry[] = [];
      startChildReader(mainCid, entries => received.push(...entries), 'fresh', 500);
      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'run' },
        launchRecord('restart failure survivor'), createdRecord(childCid), restartNotice(2),
        { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [
          { id: 'restart-send-failure', name: 'send_message', args: { Recipient: childCid, Message: 'continue' } },
        ] },
        { step_index: 4, source: 'MODEL', type: 'GENERIC', status: 'FAILED', content: 'send failed' },
      ]));
      await vi.advanceTimersByTimeAsync(800);
      expect(received.filter(e => e.kind === 'text' && e.text.startsWith('⏳'))).toEqual([]);
    });

    it('does not reactivate a kill-stopped child with send_message', async () => {
      vi.useFakeTimers();
      const mainCid = 'main-kill-stop-no-reactivate';
      const childCid = 'child-kill-stop-no-reactivate';
      const mainLog = createConvLog(tmpDir, mainCid);
      const childLog = createConvLog(tmpDir, childCid);
      const received: AntigravityCotEntry[] = [];
      startChildReader(mainCid, entries => received.push(...entries), 'fresh', 500);
      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'run' },
        launchRecord('kill stopped child'), createdRecord(childCid),
        { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [
          { name: 'manage_subagents', args: { Action: 'kill', ConversationIds: [childCid] } },
        ] },
        { step_index: 4, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'killed' },
        { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [
          { name: 'send_message', args: { Recipient: childCid, Message: 'continue' } },
        ] },
        { step_index: 6, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'accepted' },
      ]));
      appendFileSync(childLog, jsonl([childToolStep('must stay stopped', 7)]));
      await vi.advanceTimersByTimeAsync(800);
      expect(received.filter(e => e.kind === 'text' && e.text.startsWith('⏳'))).toEqual([]);
    });

    it('treats INVALID tool results as failures instead of confirming kill', async () => {
      vi.useFakeTimers();
      const mainCid = 'main-invalid-kill-result';
      const childCid = 'child-invalid-kill-result';
      const mainLog = createConvLog(tmpDir, mainCid);
      const childLog = createConvLog(tmpDir, childCid);
      const received: AntigravityCotEntry[] = [];
      startChildReader(mainCid, entries => received.push(...entries), 'fresh', 500);
      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'run' },
        launchRecord('invalid kill survivor'), createdRecord(childCid),
        { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [
          { name: 'manage_subagents', args: { Action: 'kill', ConversationIds: [childCid] } },
        ] },
        { step_index: 4, source: 'MODEL', type: 'GENERIC', status: 'INVALID', content: 'invalid kill' },
      ]));
      await vi.advanceTimersByTimeAsync(800);
      expect(received.some(e => e.kind === 'text' && e.text.startsWith('⏳'))).toBe(true);
      appendFileSync(childLog, jsonl([childToolStep('invalid kill still running', 5)]));
      await vi.advanceTimersByTimeAsync(300);
      expect(received.some(e => e.kind === 'text' && e.text.includes('invalid kill still running'))).toBe(true);
    });

    it.each(['fresh', 'baseline-existing'] as const)(
      'keeps report attribution unknown after ambiguous launch and duplicate Created (%s)',
      async mode => {
        vi.useFakeTimers();
        const t0 = Date.parse('2026-12-30T02:00:00Z');
        vi.setSystemTime(t0);
        const mainCid = `main-unknown-report-attribution-${mode}`;
        const childCid = `child-unknown-report-attribution-${mode}`;
        const mainLog = createConvLog(tmpDir, mainCid);
        const childLog = createConvLog(tmpDir, childCid);
        const calls: Array<{ entries: readonly AntigravityCotEntry[]; turnInput?: AntigravityCotTurnInput }> = [];
        const initial = [
          { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'old turn A', created_at: new Date(t0).toISOString() },
          { ...launchRecord('old role A'), created_at: new Date(t0).toISOString() },
        ];
        if (mode === 'baseline-existing') writeFileSync(mainLog, jsonl(initial));
        else {
          startChildReader(mainCid, (entries, turnInput) => calls.push({ entries, turnInput }), mode);
          appendFileSync(mainLog, jsonl(initial));
        }
        await vi.advanceTimersByTimeAsync(31 * 60_000);
        const later = [
          { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'new turn B', created_at: new Date(t0 + 31 * 60_000).toISOString() },
          { ...launchRecord('new role B', 2), created_at: new Date(t0 + 31 * 60_000).toISOString() },
          { ...createdRecord(childCid, 'DONE', 3), created_at: new Date(t0 + 31 * 60_000).toISOString() },
        ];
        appendFileSync(mainLog, jsonl(later));
        appendFileSync(childLog, jsonl([childToolStep('unknown child progress', 4)]));
        if (mode === 'baseline-existing') {
          startChildReader(mainCid, (entries, turnInput) => calls.push({ entries, turnInput }), mode);
        }
        await vi.advanceTimersByTimeAsync(400);
        appendFileSync(mainLog, jsonl([
          { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'latest turn C' },
          createdRecord(childCid, 'DONE', 5),
          { step_index: 6, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content:
            `<SYSTEM_MESSAGE>\n[Message] sender=${childCid} content=done\n</SYSTEM_MESSAGE>` },
        ]));
        await vi.advanceTimersByTimeAsync(200);
        const report = calls.find(call => call.entries.some(e => e.kind === 'text' && e.text.includes('已回报')));
        expect(report?.turnInput).toBeUndefined();
      },
    );

    it('does not let a FAILED planner consume a later tool result id', () => {
      const pending: Array<{ id: string; name: string }> = [];
      const failed = extractAntigravityCotEntriesFromRecord({
        step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'FAILED',
        tool_calls: [{ id: 'failed-call', name: 'run_command', args: {} }],
      }, pending);
      expect(failed).toEqual([]);
      expect(pending).toEqual([]);

      const success = extractAntigravityCotEntriesFromRecord({
        step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE',
        tool_calls: [{ id: 'successful-call', name: 'run_command', args: {} }],
      }, pending);
      const successId = (success[0] as { id: string }).id;
      const result = extractAntigravityCotEntriesFromRecord({
        step_index: 3, source: 'MODEL', type: 'GENERIC', content: 'done',
      }, pending);
      expect(result).toEqual([{ kind: 'tool_result', id: successId, result: 'done' }]);
    });

    it.each(['fresh', 'baseline-existing'] as const)(
      'settles old and new Created receipts by exact call id across restart (%s)',
      async mode => {
        vi.useFakeTimers();
        const mainCid = `main-restart-exact-ids-${mode}`;
        const oldChildCid = `child-restart-old-${mode}`;
        const newChildCid = `child-restart-new-${mode}`;
        const mainLog = createConvLog(tmpDir, mainCid);
        const oldChildLog = createConvLog(tmpDir, oldChildCid);
        const newChildLog = createConvLog(tmpDir, newChildCid);
        const calls: Array<{ entries: readonly AntigravityCotEntry[]; turnInput?: AntigravityCotTurnInput }> = [];
        const records = [
          { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'old turn A' },
          launchRecord('old role A', 1), restartNotice(2),
          { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'new turn B' },
          launchRecord('new role B', 3),
          { ...createdRecord(oldChildCid, 'DONE', 4), tool_call_id: 'launch-1' },
          { ...createdRecord(newChildCid, 'DONE', 5), tool_call_id: 'launch-3' },
        ];
        if (mode === 'baseline-existing') writeFileSync(mainLog, jsonl(records));
        startChildReader(mainCid, (entries, turnInput) => calls.push({ entries, turnInput }), mode);
        if (mode === 'fresh') appendFileSync(mainLog, jsonl(records));
        appendFileSync(oldChildLog, jsonl([childToolStep('old exact progress', 6)]));
        appendFileSync(newChildLog, jsonl([childToolStep('new exact progress', 7)]));
        await vi.advanceTimersByTimeAsync(400);
        const oldProgress = calls.find(call => call.entries.some(e => e.kind === 'text' && e.text.includes('old exact progress')));
        const newProgress = calls.find(call => call.entries.some(e => e.kind === 'text' && e.text.includes('new exact progress')));
        expect(oldProgress?.turnInput?.text).toBe('old turn A');
        expect(oldProgress?.entries[0]).toMatchObject({ kind: 'text', text: expect.stringContaining('[old role A]') });
        expect(newProgress?.turnInput?.text).toBe('new turn B');
        expect(newProgress?.entries[0]).toMatchObject({ kind: 'text', text: expect.stringContaining('[new role B]') });
      },
    );

    it.each(['fresh', 'baseline-existing'] as const)(
      'does not activate a new send on an old kill receipt after restart (%s)',
      async mode => {
        vi.useFakeTimers();
        const mainCid = `main-restart-old-kill-new-send-${mode}`;
        const childCid = `child-restart-old-kill-new-send-${mode}`;
        const mainLog = createConvLog(tmpDir, mainCid);
        createConvLog(tmpDir, childCid);
        const received: AntigravityCotEntry[] = [];
        const records = [
          { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'run' },
          launchRecord('generation child'), createdRecord(childCid),
          { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [
            { id: 'old-kill', name: 'manage_subagents', args: { Action: 'kill', ConversationIds: [childCid] } },
          ] },
          restartNotice(4),
          { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [
            { id: 'new-send', name: 'send_message', args: { Recipient: childCid, Message: 'continue' } },
          ] },
          { step_index: 6, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'old kill done' },
          { step_index: 7, source: 'MODEL', type: 'GENERIC', status: 'FAILED', content: 'new send failed' },
        ];
        if (mode === 'baseline-existing') writeFileSync(mainLog, jsonl(records));
        startChildReader(mainCid, entries => received.push(...entries), mode, 500);
        if (mode === 'fresh') appendFileSync(mainLog, jsonl(records));
        await vi.advanceTimersByTimeAsync(800);
        expect(received.filter(e => e.kind === 'text' && e.text.startsWith('⏳'))).toEqual([]);
      },
    );

    it.each(['fresh', 'baseline-existing'] as const)(
      'does not revive a kill-stopped child with an older send success (%s)',
      async mode => {
        vi.useFakeTimers();
        const mainCid = `main-kill-before-send-result-${mode}`;
        const childCid = `child-kill-before-send-result-${mode}`;
        const mainLog = createConvLog(tmpDir, mainCid);
        createConvLog(tmpDir, childCid);
        const received: AntigravityCotEntry[] = [];
        const records = [
          { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'run' },
          launchRecord('terminal child'), createdRecord(childCid),
          { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [
            { id: 'pending-send', name: 'send_message', args: { Recipient: childCid, Message: 'continue' } },
          ] },
          { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [
            { id: 'kill-first', name: 'manage_subagents', args: { Action: 'kill', ConversationIds: [childCid] } },
          ] },
          { step_index: 5, source: 'MODEL', type: 'GENERIC', status: 'DONE', tool_call_id: 'kill-first', content: 'killed' },
          { step_index: 6, source: 'MODEL', type: 'GENERIC', status: 'DONE', tool_call_id: 'pending-send', content: 'accepted' },
        ];
        if (mode === 'baseline-existing') writeFileSync(mainLog, jsonl(records));
        startChildReader(mainCid, entries => received.push(...entries), mode, 500);
        if (mode === 'fresh') appendFileSync(mainLog, jsonl(records));
        await vi.advanceTimersByTimeAsync(800);
        expect(received.filter(e => e.kind === 'text' && e.text.startsWith('⏳'))).toEqual([]);
      },
    );

    it.each(['fresh', 'baseline-existing'] as const)(
      'does not revive a kill-stopped child with duplicate Created (%s)',
      async mode => {
        vi.useFakeTimers();
        const mainCid = `main-kill-duplicate-created-${mode}`;
        const childCid = `child-kill-duplicate-created-${mode}`;
        const mainLog = createConvLog(tmpDir, mainCid);
        createConvLog(tmpDir, childCid);
        const received: AntigravityCotEntry[] = [];
        const records = [
          { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'run' },
          launchRecord('terminal duplicate child'), createdRecord(childCid),
          { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [
            { name: 'manage_subagents', args: { Action: 'kill', ConversationIds: [childCid] } },
          ] },
          { step_index: 4, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'killed' },
          createdRecord(childCid, 'DONE', 5),
        ];
        if (mode === 'baseline-existing') writeFileSync(mainLog, jsonl(records));
        startChildReader(mainCid, entries => received.push(...entries), mode, 500);
        if (mode === 'fresh') appendFileSync(mainLog, jsonl(records));
        await vi.advanceTimersByTimeAsync(800);
        expect(received.filter(e => e.kind === 'text' && e.text.startsWith('⏳'))).toEqual([]);
      },
    );

    it.each([29, 31])('scans restart activation before idle expiry after %s minutes', async minutes => {
      vi.useFakeTimers();
      const mainCid = `main-restart-activity-${minutes}`;
      const childCid = `child-restart-activity-${minutes}`;
      const mainLog = createConvLog(tmpDir, mainCid);
      const childLog = createConvLog(tmpDir, childCid);
      const received: AntigravityCotEntry[] = [];
      startChildReader(mainCid, entries => received.push(...entries));
      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'run' },
        launchRecord('restart timed survivor'), createdRecord(childCid), restartNotice(2),
      ]));
      await vi.advanceTimersByTimeAsync(minutes * 60_000);
      appendFileSync(mainLog, jsonl([
        { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [
          { id: `send-${minutes}`, name: 'send_message', args: { Recipient: childCid, Message: 'continue' } },
        ] },
      ]));
      appendFileSync(childLog, jsonl([childToolStep(`restart activity ${minutes}`, 4)]));
      await vi.advanceTimersByTimeAsync(400);
      expect(received.some(e => e.kind === 'text' && e.text.includes(`restart activity ${minutes}`))).toBe(true);
    });

    it('allows an explicit send success to revive restart-stop after 31 minutes', async () => {
      vi.useFakeTimers();
      const mainCid = 'main-restart-success-after-31';
      const childCid = 'child-restart-success-after-31';
      const mainLog = createConvLog(tmpDir, mainCid);
      const childLog = createConvLog(tmpDir, childCid);
      const received: AntigravityCotEntry[] = [];
      startChildReader(mainCid, entries => received.push(...entries));
      appendFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'run' },
        launchRecord('restart success survivor'), createdRecord(childCid), restartNotice(2),
      ]));
      await vi.advanceTimersByTimeAsync(31 * 60_000);
      appendFileSync(mainLog, jsonl([
        { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [
          { id: 'send-after-31', name: 'send_message', args: { Recipient: childCid, Message: 'continue' } },
        ] },
        { step_index: 4, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'accepted' },
      ]));
      appendFileSync(childLog, jsonl([childToolStep('restart success after 31', 5)]));
      await vi.advanceTimersByTimeAsync(400);
      expect(received.some(e => e.kind === 'text' && e.text.includes('restart success after 31'))).toBe(true);
    });

    it('uses turn-input timestamps for replayed planners without created_at', async () => {
      vi.useFakeTimers();
      const t0 = Date.parse('2026-12-30T02:00:00Z');
      const mainCid = 'main-replay-missing-planner-time';
      const childCid = 'child-replay-missing-planner-time';
      const mainLog = createConvLog(tmpDir, mainCid);
      createConvLog(tmpDir, childCid);
      const calls: Array<{ entries: readonly AntigravityCotEntry[]; turnInput?: AntigravityCotTurnInput }> = [];
      writeFileSync(mainLog, jsonl([
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'old turn A', created_at: new Date(t0).toISOString() },
        launchRecord('old role A'),
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'new turn B', created_at: new Date(t0 + 31 * 60_000).toISOString() },
        launchRecord('new role B', 2), createdRecord(childCid, 'DONE', 3),
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'latest turn C', created_at: new Date(t0 + 32 * 60_000).toISOString() },
        createdRecord(childCid, 'DONE', 5),
      ]));
      vi.setSystemTime(t0 + 32 * 60_000);
      startChildReader(mainCid, (entries, turnInput) => calls.push({ entries, turnInput }), 'baseline-existing');
      appendFileSync(mainLog, jsonl([
        { step_index: 6, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content:
          `<SYSTEM_MESSAGE>\n[Message] sender=${childCid} content=done\n</SYSTEM_MESSAGE>` },
      ]));
      await vi.advanceTimersByTimeAsync(200);
      const report = calls.find(call => call.entries.some(e => e.kind === 'text' && e.text.includes('已回报')));
      expect(report?.turnInput).toBeUndefined();
    });
  });
});
