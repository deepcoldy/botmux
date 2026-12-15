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
      expect(forward).toHaveBeenCalled(); expect(forward.mock.calls[0][1]).toBe(Buffer.byteLength(history));
      expect(entries).not.toHaveBeenCalled();
      appendFileSync(transcriptPath, jsonl([{ type: 'GENERIC', source: 'MODEL', step_index: 502, content: 'current result' }]));
      await vi.advanceTimersByTimeAsync(40);
      expect(entries).toHaveBeenCalledWith(
        [{ kind: 'tool_result', id: 'current-tool', result: 'current result' }],
        undefined,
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
});
