import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let resolvedPath = '';
let resolvedKind: string = 'claude';
// Per-sessionId override map for multi-session overview tests; falls back to the
// single resolvedPath when a sessionId has no entry (back-compat for old tests).
let resolvedPaths: Record<string, string> = {};

vi.mock('../src/services/transcript-resolver.js', () => ({
  resolveSessionTranscriptPath: vi.fn((q?: { sessionId?: string }) => {
    const p = (q?.sessionId && resolvedPaths[q.sessionId]) || resolvedPath;
    return p ? { path: p, kind: resolvedKind } : null;
  }),
}));

import { buildSafeInsightConversation, buildSafeInsightOverview, buildSafeInsightReport, buildSafeInsightTurnDetail } from '../src/services/insight/report.js';
import { buildSubagentLanes } from '../src/services/insight/subagent-reader.js';

let dir = '';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'botmux-insight-report-'));
  resolvedPath = '';
  resolvedKind = 'claude';
  resolvedPaths = {};
});

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function writeClaudeFailureFixture(count: number): string {
  const path = join(dir, 'claude.jsonl');
  const lines: string[] = [
    JSON.stringify({ type: 'user', timestamp: '2026-06-17T01:00:00.000Z', message: { role: 'user', content: 'fix' } }),
  ];
  for (let i = 0; i < count; i++) {
    lines.push(JSON.stringify({
      type: 'assistant',
      timestamp: `2026-06-17T01:00:0${i + 1}.000Z`,
      message: { role: 'assistant', content: [{ type: 'tool_use', id: `t${i}`, name: 'Bash', input: { command: `curl https://x.test?a=secret-${i}` } }] },
    }));
    lines.push(JSON.stringify({
      type: 'user',
      timestamp: `2026-06-17T01:00:1${i + 1}.000Z`,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, is_error: true, content: `sk-secret-${i}` }] },
    }));
  }
  writeFileSync(path, lines.join('\n') + '\n', 'utf-8');
  return path;
}

function writeClaudeDiagnosticFixture(): string {
  const path = join(dir, 'claude-diagnostics.jsonl');
  const lines: string[] = [
    JSON.stringify({ type: 'user', timestamp: '2026-06-17T01:00:00.000Z', message: { role: 'user', content: 'diagnose' } }),
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-06-17T01:00:01.000Z',
      message: { id: 'm-edit', role: 'assistant', usage: { input_tokens: 500, output_tokens: 30, cache_read_input_tokens: 100, cache_creation_input_tokens: 10 }, content: [{ type: 'tool_use', id: 'e1', name: 'Edit', input: { file_path: '/secret/a.ts' } }] },
    }),
    JSON.stringify({
      type: 'user',
      timestamp: '2026-06-17T01:00:02.000Z',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'e1', content: 'ok' }] },
    }),
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-06-17T01:00:03.000Z',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'pnpm build --token sk-secret' } }] },
    }),
    JSON.stringify({
      type: 'user',
      timestamp: '2026-06-17T01:01:15.000Z',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'b1', content: 'done' }] },
    }),
  ];
  writeFileSync(path, lines.join('\n') + '\n', 'utf-8');
  return path;
}

function writeClaudeReadWriteOnlyFixture(): string {
  const path = join(dir, 'claude-read-write-only.jsonl');
  const lines: string[] = [
    JSON.stringify({ type: 'user', timestamp: '2026-06-17T01:00:00.000Z', message: { role: 'user', content: 'make the small edit' } }),
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-06-17T01:00:01.000Z',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'e1', name: 'Edit', input: { file_path: '/secret/a.ts' } }] },
    }),
    JSON.stringify({
      type: 'user',
      timestamp: '2026-06-17T01:00:02.000Z',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'e1', content: 'ok' }] },
    }),
  ];
  writeFileSync(path, lines.join('\n') + '\n', 'utf-8');
  return path;
}

function writeCodexWorkSummaryFixture(): string {
  const path = join(dir, 'codex-work-summary.jsonl');
  const patch = [
    '*** Begin Patch',
    '*** Update File: src/app.ts',
    '@@',
    '-old',
    '+new',
    '+extra',
    '*** Update File: /secret/project/src/other.ts',
    '@@',
    '-gone',
    '+kept',
    '*** End Patch',
  ].join('\n');
  const lines = [
    JSON.stringify({ type: 'event_msg', timestamp: '2026-06-17T01:00:00.000Z', payload: { type: 'user_message', message: 'summarize work' } }),
    JSON.stringify({
      type: 'response_item',
      timestamp: '2026-06-17T01:00:01.000Z',
      payload: { type: 'function_call', call_id: 'r1', name: 'read_file', arguments: JSON.stringify({ file_path: '/secret/project/src/app.ts' }) },
    }),
    JSON.stringify({
      type: 'response_item',
      timestamp: '2026-06-17T01:00:02.000Z',
      payload: { type: 'function_call_output', call_id: 'r1', output: 'ok' },
    }),
    JSON.stringify({
      type: 'response_item',
      timestamp: '2026-06-17T01:00:03.000Z',
      payload: { type: 'custom_tool_call', call_id: 'p1', name: 'apply_patch', input: patch },
    }),
    JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-06-17T01:00:04.000Z',
      payload: { type: 'patch_apply_end', call_id: 'p1', success: true },
    }),
    JSON.stringify({
      type: 'response_item',
      timestamp: '2026-06-17T01:00:05.000Z',
      payload: { type: 'function_call', call_id: 'e1', name: 'Edit', arguments: JSON.stringify({ file_path: '/secret/project/src/edit.ts', old_string: 'one\nold', new_string: 'one\nnew\nextra' }) },
    }),
    JSON.stringify({
      type: 'response_item',
      timestamp: '2026-06-17T01:00:06.000Z',
      payload: { type: 'function_call_output', call_id: 'e1', output: 'ok' },
    }),
    JSON.stringify({
      type: 'response_item',
      timestamp: '2026-06-17T01:00:07.000Z',
      payload: { type: 'function_call', call_id: 'c1', name: 'exec_command', arguments: JSON.stringify({ cmd: 'pnpm test --token sk-secret' }) },
    }),
    JSON.stringify({
      type: 'response_item',
      timestamp: '2026-06-17T01:00:09.000Z',
      payload: { type: 'function_call_output', call_id: 'c1', output: 'Wall time: 2s\nProcess exited with code 1\nTOKEN=secret' },
    }),
    JSON.stringify({
      type: 'response_item',
      timestamp: '2026-06-17T01:00:10.000Z',
      payload: { type: 'function_call', call_id: 'c2', name: 'exec_command', arguments: JSON.stringify({ cmd: 'pnpm test --token sk-secret' }) },
    }),
    JSON.stringify({
      type: 'response_item',
      timestamp: '2026-06-17T01:00:11.000Z',
      payload: { type: 'function_call_output', call_id: 'c2', output: 'Wall time: 1s\nProcess exited with code 0' },
    }),
  ];
  writeFileSync(path, lines.join('\n') + '\n', 'utf-8');
  return path;
}

function writeClaudeLateFailureFixture(): string {
  const path = join(dir, 'claude-late-failure.jsonl');
  const lines: string[] = [
    JSON.stringify({ type: 'user', timestamp: '2026-06-17T01:00:00.000Z', message: { role: 'user', content: 'late failures' } }),
  ];
  for (let i = 0; i < 3; i++) {
    lines.push(JSON.stringify({
      type: 'assistant',
      timestamp: `2026-06-17T01:00:0${i + 1}.000Z`,
      message: { role: 'assistant', content: [{ type: 'tool_use', id: `r${i}`, name: 'Read', input: { file_path: `/secret/${i}.ts` } }] },
    }));
    lines.push(JSON.stringify({
      type: 'user',
      timestamp: `2026-06-17T01:00:1${i + 1}.000Z`,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `r${i}`, content: 'ok' }] },
    }));
  }
  for (let i = 0; i < 2; i++) {
    lines.push(JSON.stringify({
      type: 'assistant',
      timestamp: `2026-06-17T01:00:2${i + 1}.000Z`,
      message: { role: 'assistant', content: [{ type: 'tool_use', id: `b${i}`, name: 'Bash', input: { command: `deploy --token sk-secret-${i}` } }] },
    }));
    lines.push(JSON.stringify({
      type: 'user',
      timestamp: `2026-06-17T01:00:3${i + 1}.000Z`,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `b${i}`, is_error: true, content: 'failed' }] },
    }));
  }
  writeFileSync(path, lines.join('\n') + '\n', 'utf-8');
  return path;
}

// One blocking interactive tool (ask-question / plan approval) whose result
// arrives 119s later — the user was away, not the agent working. Used to prove
// that wait time is counted as an action but never as work-time or a slow span.
function writeClaudeInteractiveWaitFixture(tool: string): string {
  const path = join(dir, 'claude-wait.jsonl');
  const lines = [
    JSON.stringify({ type: 'user', timestamp: '2026-06-17T01:00:00.000Z', message: { role: 'user', content: 'ask me' } }),
    JSON.stringify({ type: 'assistant', timestamp: '2026-06-17T01:00:01.000Z', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'w1', name: tool, input: {} }] } }),
    JSON.stringify({ type: 'user', timestamp: '2026-06-17T01:02:00.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'w1', content: 'answered' }] } }),
  ];
  writeFileSync(path, lines.join('\n') + '\n', 'utf-8');
  return path;
}

// turn 0: prompt + narration + a tool_use span. turn 1: prompt + narration, NO
// tool (a fully tool-less turn). Used to prove agent narration is gated to
// detail=spans / conversation, and that a tool-less turn still renders.
function writeClaudeNarrationFixture(): string {
  const path = join(dir, 'claude-narration.jsonl');
  const lines = [
    JSON.stringify({ type: 'user', timestamp: '2026-06-17T01:00:00.000Z', message: { role: 'user', content: 'fix' } }),
    JSON.stringify({ type: 'assistant', timestamp: '2026-06-17T01:00:01.000Z', message: { id: 'm1', role: 'assistant', content: [
      { type: 'text', text: 'Looking into it. token=sk-abcdef1234567890' },
      { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/a/b.ts' } },
    ] } }),
    JSON.stringify({ type: 'user', timestamp: '2026-06-17T01:00:02.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } }),
    JSON.stringify({ type: 'user', timestamp: '2026-06-17T01:00:03.000Z', message: { role: 'user', content: 'and explain' } }),
    JSON.stringify({ type: 'assistant', timestamp: '2026-06-17T01:00:04.000Z', message: { id: 'm2', role: 'assistant', content: [
      { type: 'text', text: 'It does X.' },
    ] } }),
  ];
  writeFileSync(path, lines.join('\n') + '\n', 'utf-8');
  return path;
}

// A session mixing real reads/edits with planning tools (TodoWrite/TodoRead).
// Planning tools must NOT count as edit/research, or they corrupt the r/w ratio.
function writeClaudePlanningFixture(): string {
  const path = join(dir, 'claude-planning.jsonl');
  const spans = [
    { name: 'Read', input: { file_path: '/x/a.ts' } },
    { name: 'Read', input: { file_path: '/x/b.ts' } },
    { name: 'Edit', input: { file_path: '/x/a.ts' } },
    { name: 'TodoWrite', input: { todos: [{ content: 'plan', status: 'pending' }] } },
    { name: 'TodoRead', input: {} },
  ];
  const lines: string[] = [
    JSON.stringify({ type: 'user', timestamp: '2026-06-17T01:00:00.000Z', message: { role: 'user', content: 'work' } }),
  ];
  spans.forEach((s, i) => {
    lines.push(JSON.stringify({
      type: 'assistant',
      timestamp: `2026-06-17T01:00:0${i + 1}.000Z`,
      message: { role: 'assistant', content: [{ type: 'tool_use', id: `p${i}`, name: s.name, input: s.input }] },
    }));
    lines.push(JSON.stringify({
      type: 'user',
      timestamp: `2026-06-17T01:00:0${i + 1}.500Z`,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `p${i}`, content: 'ok' }] },
    }));
  });
  writeFileSync(path, lines.join('\n') + '\n', 'utf-8');
  return path;
}

// One genuine tool error + two user-rejected tool uses (the canonical Claude
// Code rejection string). Only the genuine error must count as a failure.
function writeClaudeRejectionFixture(): string {
  const path = join(dir, 'claude-rejection.jsonl');
  const REJECT = 'The user doesn\'t want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was not written to the file).';
  const cases: Array<{ tool: string; err: string }> = [
    { tool: 'Bash', err: '<tool_use_error>Exit code 1: command not found</tool_use_error>' }, // genuine
    { tool: 'Edit', err: REJECT },     // user rejected an edit
    { tool: 'AskUserQuestion', err: REJECT }, // user dismissed a question
  ];
  const lines: string[] = [
    JSON.stringify({ type: 'user', timestamp: '2026-06-17T01:00:00.000Z', message: { role: 'user', content: 'go' } }),
  ];
  cases.forEach((c, i) => {
    lines.push(JSON.stringify({ type: 'assistant', timestamp: `2026-06-17T01:00:0${i + 1}.000Z`, message: { role: 'assistant', content: [{ type: 'tool_use', id: `j${i}`, name: c.tool, input: { command: 'x' } }] } }));
    lines.push(JSON.stringify({ type: 'user', timestamp: `2026-06-17T01:00:0${i + 1}.500Z`, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `j${i}`, is_error: true, content: c.err }] } }));
  });
  writeFileSync(path, lines.join('\n') + '\n', 'utf-8');
  return path;
}

// N Read spans + M Edit spans, for testing the pooled overview read/write ratio.
function writeClaudeRwFixture(name: string, reads: number, edits: number): string {
  const path = join(dir, `claude-rw-${name}.jsonl`);
  const lines: string[] = [
    JSON.stringify({ type: 'user', timestamp: '2026-06-17T01:00:00.000Z', message: { role: 'user', content: 'work' } }),
  ];
  let n = 0;
  const add = (tool: string, input: unknown) => {
    n++;
    const id = `${name}-${n}`;
    lines.push(JSON.stringify({ type: 'assistant', timestamp: '2026-06-17T01:00:01.000Z', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: tool, input }] } }));
    lines.push(JSON.stringify({ type: 'user', timestamp: '2026-06-17T01:00:02.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } }));
  };
  for (let i = 0; i < reads; i++) add('Read', { file_path: `/x/r${i}.ts` });
  for (let i = 0; i < edits; i++) add('Edit', { file_path: `/x/e${i}.ts` });
  writeFileSync(path, lines.join('\n') + '\n', 'utf-8');
  return path;
}

describe('SafeInsightReport', () => {
  it('returns summary without spans and sorts suggestions by severity', () => {
    resolvedPath = writeClaudeFailureFixture(3);
    const report = buildSafeInsightReport({
      cliId: 'claude-code',
      sessionId: 's1',
      cwd: dir,
    }, { detail: 'summary', now: () => new Date('2026-06-17T02:00:00.000Z') });

    expect(report.status).toBe('ok');
    expect(report.meta.detail).toBe('summary');
    expect(report.spans).toBeUndefined();
    expect(report.agg).toMatchObject({ totalSpans: 3, failedSpans: 3, slowSpans: 0 });
    expect(report.suggestions[0]).toMatchObject({ id: 'high_tool_failure', severity: 'bad' });
    expect(report.diagnostics[0]).toMatchObject({
      id: 'high_tool_failure',
      suggestionId: 'high_tool_failure',
      kind: 'tool_failure',
      severity: 'bad',
      targets: { tools: ['Bash'] },
      stats: { failedSpans: 3, matchedSpans: 3, returnedSpans: 0, topTool: 'Bash', topToolFailures: 3 },
    });
    expect(report.diagnostics[0].targets.spanIndexes).toBeUndefined();
  });

  it('returns only safe span summaries for detail=spans', () => {
    resolvedPath = writeClaudeFailureFixture(1);
    const report = buildSafeInsightReport({
      cliId: 'claude-code',
      sessionId: 's1',
      cwd: dir,
    }, { detail: 'spans', now: () => new Date('2026-06-17T02:00:00.000Z') });

    expect(report.spans).toHaveLength(1);
    expect(report.spans![0]).toMatchObject({
      tool: 'Bash',
      phase: 'run',
      turnIndex: 0,
      inputSummary: 'shell command',
      outputSummary: 'tool error',
      intent: { kind: 'unknown' },
      result: { category: 'command_failed' },
      tags: expect.arrayContaining(['failure', 'diagnostic']),
      evidence: {
        command: { text: 'curl https://x.test?<redacted>', truncated: false },
        output: { text: '<redacted>', truncated: false },
      },
      detail: expect.objectContaining({
        evidence: {
          command: { text: 'curl https://x.test?<redacted>', truncated: false },
          output: { text: '<redacted>', truncated: false },
        },
      }),
    });
    expect(JSON.stringify(report)).not.toContain('sk-secret');
    expect(JSON.stringify(report)).not.toContain('a=secret');
  });

  it('returns diagnostic targets that point at visible safe spans and expose truncation stats', () => {
    resolvedPath = writeClaudeFailureFixture(3);
    const report = buildSafeInsightReport({
      cliId: 'claude-code',
      sessionId: 's1',
      cwd: dir,
    }, { detail: 'spans', maxSpans: 2, now: () => new Date('2026-06-17T02:00:00.000Z') });

    expect(report.spans).toHaveLength(2);
    expect(report.meta.capped).toBe(true);
    expect(report.diagnostics[0]).toMatchObject({
      id: 'high_tool_failure',
      kind: 'tool_failure',
      targets: { spanIndexes: [0, 1], turnIndexes: [0], tools: ['Bash'] },
      stats: { failedSpans: 3, matchedSpans: 3, returnedSpans: 2 },
    });
  });

  it('prioritizes diagnostic evidence over a simple transcript prefix when capped', () => {
    resolvedPath = writeClaudeLateFailureFixture();
    const report = buildSafeInsightReport({
      cliId: 'claude-code',
      sessionId: 's1',
      cwd: dir,
    }, { detail: 'spans', maxSpans: 3, now: () => new Date('2026-06-17T02:00:00.000Z') });

    expect(report.spans?.map(s => s.tool)).toEqual(['Read', 'Bash', 'Bash']);
    expect(report.diagnostics[0]).toMatchObject({
      id: 'tool_failure_present',
      kind: 'tool_failure',
      targets: { spanIndexes: [1, 2], turnIndexes: [0], tools: ['Bash'] },
      stats: { failedSpans: 2, matchedSpans: 2, returnedSpans: 2 },
    });
    expect(JSON.stringify(report)).not.toContain('sk-secret');
  });

  it('builds slow-span and read/write diagnostics without leaking raw text', () => {
    resolvedPath = writeClaudeDiagnosticFixture();
    const report = buildSafeInsightReport({
      cliId: 'claude-code',
      sessionId: 's1',
      cwd: dir,
    }, { detail: 'spans', now: () => new Date('2026-06-17T02:00:00.000Z') });

    const slow = report.diagnostics.find(d => d.id === 'slow_span');
    const rw = report.diagnostics.find(d => d.id === 'low_read_write_ratio');
    expect(report.spans?.[0]).toMatchObject({
      intent: { kind: 'edit_file', subject: 'a.ts' },
      result: { category: 'ok' },
      tags: expect.arrayContaining(['read_write_imbalance', 'diagnostic']),
    });
    expect(report.spans?.[1]).toMatchObject({
      intent: { kind: 'run_script', subject: 'pnpm build', detail: 'build' },
      result: { category: 'ok' },
      tags: expect.arrayContaining(['slow', 'read_write_imbalance', 'diagnostic']),
      detail: expect.objectContaining({
        headline: expect.objectContaining({ id: 'span_slow' }),
        intent: { kind: 'run_script', subject: 'pnpm build', detail: 'build' },
        result: { category: 'ok' },
        turnIndex: 0,
      }),
    });
    expect(slow).toMatchObject({
      kind: 'slow_span',
      targets: { spanIndexes: [1], turnIndexes: [0], tools: ['Bash'] },
      stats: { slowSpansTotal: 1, returnedSpans: 1, slowestTool: 'Bash', slowestDurationMs: 72_000 },
    });
    expect(rw).toMatchObject({
      kind: 'read_write_imbalance',
      targets: { spanIndexes: [0, 1], turnIndexes: [0], tools: ['Edit', 'Bash'] },
      stats: { readWriteRatio: 0, readSpans: 0, writeSpans: 1, matchedSpans: 2, returnedSpans: 2 },
    });
    expect(report.turnDiagnostics).toEqual([
      expect.objectContaining({
        turnIndex: 0,
        severity: 'warn',
        headline: expect.objectContaining({ id: 'turn_has_slow_spans' }),
        metrics: { reads: 0, edits: 1, runs: 1, failures: 0, durationMs: 73_000 },
        spanIndexes: [0, 1],
        tags: expect.arrayContaining(['slow', 'read_write_imbalance']),
      }),
    ]);
    expect(report.recommendations).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: 'split_slow_operation',
        diagnosticId: 'slow_span',
        impact: expect.objectContaining({ id: 'impact_slow_spans' }),
        why: expect.objectContaining({ id: 'why_slow_span_dominates' }),
        nextActions: expect.arrayContaining([
          expect.objectContaining({ id: 'narrow_or_split_slow_operation' }),
        ]),
        evidence: expect.objectContaining({ spanIndexes: [1], turnIndexes: [0] }),
      }),
      expect.objectContaining({
        id: 'add_read_pass_before_edit',
        diagnosticId: 'low_read_write_ratio',
      }),
    ]));
    expect(report.turnTimeline).toEqual([
      expect.objectContaining({
        turnIndex: 0,
        severity: 'warn',
        prompt: { text: 'diagnose', truncated: false },
        context: {
          turnIndex: 0,
          inputTokens: 500,
          outputTokens: 30,
          cacheReadTokens: 100,
          cacheCreateTokens: 10,
          contextTokens: 610,
          totalTokens: 640,
        },
        headline: expect.objectContaining({ id: 'turn_has_slow_spans' }),
        metrics: { reads: 0, edits: 1, runs: 1, failures: 0, durationMs: 73_000 },
        events: [
          expect.objectContaining({
            kind: 'edit',
            spanIndex: 0,
            label: expect.objectContaining({ id: 'timeline_span_completed' }),
            intent: { kind: 'edit_file', subject: 'a.ts' },
          }),
          expect.objectContaining({
            kind: 'run',
            spanIndex: 1,
            label: expect.objectContaining({ id: 'timeline_span_completed' }),
            intent: { kind: 'run_script', subject: 'pnpm build', detail: 'build' },
            evidence: {
              command: { text: 'pnpm build --token <redacted>', truncated: false },
              output: { text: 'done', truncated: false },
            },
          }),
        ],
      }),
    ]);
    expect('conversation' in report).toBe(false);
    expect(JSON.stringify(report)).not.toContain('/secret/a.ts');
    expect(JSON.stringify(report)).not.toContain('sk-secret');
  });

  it('returns paged full turn prompt with same-turn agent messages', () => {
    resolvedPath = writeClaudeDiagnosticFixture();
    const turn = buildSafeInsightTurnDetail({
      cliId: 'claude-code',
      sessionId: 's1',
      cwd: dir,
    }, 0, { offset: 0, limit: 4 });

    expect(turn).toMatchObject({
      status: 'ok',
      turnIndex: 0,
      offset: 0,
      limit: 4,
      total: 8,
      nextOffset: 4,
      hasMore: true,
      prompt: { text: 'diag', truncated: true },
    });
    expect(turn.messages).toEqual([
      expect.objectContaining({
        role: 'agent',
        event: expect.objectContaining({ kind: 'edit', spanIndex: 0 }),
      }),
      expect.objectContaining({
        role: 'agent',
        severity: 'warn',
        tags: expect.arrayContaining(['slow']),
        event: expect.objectContaining({
          kind: 'run',
          evidence: {
            command: { text: 'pnpm build --token <redacted>', truncated: false },
            output: { text: 'done', truncated: false },
          },
        }),
      }),
    ]);
  });

  it('returns paged and filterable conversation projection without bloating the report', () => {
    resolvedPath = writeClaudeDiagnosticFixture();
    const page = buildSafeInsightConversation({
      cliId: 'claude-code',
      sessionId: 's1',
      cwd: dir,
    }, { offset: 0, limit: 2 });

    expect(page).toMatchObject({
      status: 'ok',
      offset: 0,
      limit: 2,
      total: 3,
      nextOffset: 2,
      hasMore: true,
    });
    expect(page.messages).toEqual([
      expect.objectContaining({ role: 'user', text: 'diagnose', severity: 'warn' }),
      expect.objectContaining({ role: 'agent', event: expect.objectContaining({ kind: 'edit' }) }),
    ]);

    const filtered = buildSafeInsightConversation({
      cliId: 'claude-code',
      sessionId: 's1',
      cwd: dir,
    }, { tag: 'slow', q: 'pnpm build' });
    expect(filtered).toMatchObject({ total: 1, hasMore: false });
    expect(filtered.messages[0]).toMatchObject({
      role: 'agent',
      severity: 'warn',
      tags: expect.arrayContaining(['slow']),
      event: expect.objectContaining({
        evidence: {
          command: { text: 'pnpm build --token <redacted>', truncated: false },
          output: { text: 'done', truncated: false },
        },
      }),
    });

    const noTurns = buildSafeInsightConversation({
      cliId: 'claude-code',
      sessionId: 's1',
      cwd: dir,
    }, { turnIndexes: [99] });
    expect(noTurns).toMatchObject({ total: 0, hasMore: false, messages: [] });
  });

  it.each([
    ['claude', 'claude-code', (text: string) => ({ type: 'user', message: { role: 'user', content: text } })],
    ['codex', 'codex', (text: string) => ({ type: 'event_msg', payload: { type: 'user_message', message: text } })],
    ['antigravity', 'antigravity', (text: string) => ({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: text })],
  ] as const)('searches scrubbed full %s prompts while returning the same paged previews', (kind, cliId, entry) => {
    const head = `headwordalpha ${'detail '.repeat(110)}`;
    const tail = 'tailwordomega';
    const token = 'sk-synthetic-replay-canary';
    const prompt = `${head}${tail} ${token}`;
    resolvedKind = kind;
    resolvedPath = join(dir, 'replay-search.jsonl');
    // A same-turn agent reply must not inherit the prompt's search text.
    const reply = kind === 'claude'
      ? [{ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'acknowledged' }] } }]
      : [];
    writeFileSync(resolvedPath, [entry(prompt), ...reply, entry('unrelated turn'), entry(`follow-up ${tail}`)]
      .map(row => JSON.stringify(row) + '\n').join(''));
    const query = { cliId, sessionId: 's1', cwd: dir };
    const preview = expect.objectContaining({
      turnIndex: 0, role: 'user', text: `${head.slice(0, 399)}…`, truncated: true,
    });

    const full = buildSafeInsightTurnDetail(query, 0);
    expect(full.prompt?.text).toContain(`${tail} <redacted>`);
    expect(full.prompt?.text.includes(token)).toBe(false);
    expect(buildSafeInsightConversation(query).messages[0]).toEqual(preview);
    expect(buildSafeInsightConversation(query, { q: ' HEADWORDALPHA ' })).toMatchObject({
      total: 1, hasMore: false, messages: [preview],
    });
    // The synthetic truncation ellipsis in the returned preview stays searchable:
    // the haystack must union the preview text with the full search text.
    expect(buildSafeInsightConversation(query, { q: '…' })).toMatchObject({
      total: 1, messages: [preview],
    });
    expect(buildSafeInsightConversation(query, { q: token })).toMatchObject({ total: 0, messages: [] });
    expect(buildSafeInsightConversation(query, { q: tail, maxTranscriptBytes: 1 })).toMatchObject({
      partial: true, total: 0, messages: [],
    });

    const page = buildSafeInsightConversation(query, { q: tail, limit: 1 });
    expect(page).toMatchObject({ total: 2, hasMore: true, nextOffset: 1, messages: [preview] });
    expect(JSON.stringify(page).includes(token)).toBe(false);
    expect(JSON.stringify(page).includes(tail)).toBe(false);
    expect(buildSafeInsightConversation(query, { q: tail, limit: 1, offset: page.nextOffset })).toMatchObject({
      total: 2, hasMore: false, messages: [expect.objectContaining({ turnIndex: 2, text: `follow-up ${tail}` })],
    });
  });

  it('summarizes changed files and commands for detail reports without leaking absolute paths or secrets', () => {
    resolvedKind = 'codex';
    resolvedPath = writeCodexWorkSummaryFixture();
    const report = buildSafeInsightReport({
      cliId: 'codex',
      sessionId: 's1',
      cwd: '/secret/project',
    }, { detail: 'spans', now: () => new Date('2026-06-17T02:00:00.000Z') });

    expect(report.workSummary?.fileChanges).toEqual([
      expect.objectContaining({
        path: 'src/app.ts',
        reads: 1,
        edits: 1,
        added: 3,
        removed: 2,
        turnIndexes: [0],
      }),
      expect.objectContaining({
        path: 'src/edit.ts',
        reads: 0,
        edits: 1,
        added: 3,
        removed: 2,
        turnIndexes: [0],
      }),
      expect.objectContaining({
        path: 'src/other.ts',
        reads: 0,
        edits: 1,
        added: 3,
        removed: 2,
        turnIndexes: [0],
      }),
    ]);
    expect(report.workSummary?.commandsRun).toEqual([
      expect.objectContaining({
        command: { text: 'pnpm test --token <redacted>', truncated: false },
        count: 2,
        failures: 1,
        totalDurationMs: 3000,
        maxDurationMs: 2000,
        lastStatus: 'ok',
        turnIndexes: [0],
      }),
    ]);
    expect(JSON.stringify(report.workSummary)).not.toContain('/secret/project');
    expect(JSON.stringify(report.workSummary)).not.toContain('sk-secret');
    expect(JSON.stringify(report.workSummary)).not.toContain('TOKEN=secret');
  });

  it('supports TRAE by reusing the Codex-family rollout reader', () => {
    resolvedKind = 'traex';
    resolvedPath = writeCodexWorkSummaryFixture();
    const report = buildSafeInsightReport({
      cliId: 'traex',
      sessionId: 's1',
      cwd: '/secret/project',
    }, { detail: 'spans', now: () => new Date('2026-06-17T02:00:00.000Z') });

    expect(report.status).toBe('ok');
    expect(report.agg.totalSpans).toBe(5);
    expect(report.workSummary?.commandsRun[0]).toMatchObject({
      command: { text: 'pnpm test --token <redacted>', truncated: false },
      count: 2,
      failures: 1,
    });
  });

  it('keeps each turn prompt, errors and tail events when turnAware sampling exceeds the limit', () => {
    const from = Date.parse('2026-06-17T00:00:00Z');
    const path = join(dir, 'claude-signal-turn.jsonl');
    const lines: string[] = [
      JSON.stringify({ type: 'user', timestamp: new Date(from).toISOString(), message: { role: 'user', content: 'PROMPT_MARKER investigate' } }),
    ];
    for (let i = 0; i < 300; i++) {
      lines.push(JSON.stringify({
        type: 'assistant', timestamp: new Date(from + (i * 2 + 1) * 1000).toISOString(),
        message: { role: 'assistant', content: [{ type: 'tool_use', id: `t${i}`, name: 'Bash', input: { command: `echo step-${i}` } }] },
      }));
      lines.push(JSON.stringify({
        type: 'user', timestamp: new Date(from + (i * 2 + 2) * 1000).toISOString(),
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, is_error: i === 5,
          content: i === 5 ? 'EARLY_FAILURE_MARKER' : i === 299 ? 'FINAL_CONCLUSION_MARKER' : `ok-${i}` }] },
      }));
    }
    writeFileSync(path, lines.join('\n') + '\n', 'utf-8');
    resolvedPath = path;
    const q = { cliId: 'claude-code', sessionId: 'signal-turn', cwd: '/tmp/project' };
    const activityWindow = { from, to: from + 3600_000, contextTurns: 0 };
    const sampled = buildSafeInsightConversation(q, { limit: 50, turnAware: true, activityWindow });
    const sampledText = JSON.stringify(sampled.messages);
    expect(sampled.messages.length).toBeLessThanOrEqual(50);
    expect(sampled.hasMore).toBe(true);
    expect(sampled.nextOffset).toBeUndefined();
    expect(sampledText).toContain('PROMPT_MARKER');
    expect(sampledText).toContain('EARLY_FAILURE_MARKER');
    expect(sampledText).toContain('FINAL_CONCLUSION_MARKER');
  });

  it('keeps every turn prompt, narration and first failure when many turns exceed the turnAware limit', () => {
    const from = Date.parse('2026-06-17T00:00:00Z');
    const path = join(dir, 'claude-many-turns.jsonl');
    const lines: string[] = [];
    let clock = 0;
    const stamp = () => new Date(from + (++clock) * 1000).toISOString();
    for (let turn = 0; turn < 30; turn++) {
      lines.push(JSON.stringify({
        type: 'user', timestamp: stamp(), message: { role: 'user', content: `PROMPT_${turn} investigate` },
      }));
      lines.push(JSON.stringify({
        type: 'assistant', timestamp: stamp(),
        message: { role: 'assistant', content: [{ type: 'text', text: `SAY_${turn} narration` }] },
      }));
      for (let step = 0; step < 10; step++) {
        const id = `tool_${turn}_${step}`;
        lines.push(JSON.stringify({
          type: 'assistant', timestamp: stamp(),
          message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command: `echo ${turn}-${step}` } }] },
        }));
        lines.push(JSON.stringify({
          type: 'user', timestamp: stamp(),
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: true,
            content: `ERROR_${turn}_${step}` }] },
        }));
      }
    }
    writeFileSync(path, lines.join('\n') + '\n', 'utf-8');
    resolvedPath = path;
    const q = { cliId: 'claude-code', sessionId: 'many-turns', cwd: '/tmp/project' };
    const activityWindow = { from, to: from + 10_000_000, contextTurns: 0 };
    const sampled = buildSafeInsightConversation(q, { limit: 200, turnAware: true, activityWindow });
    const sampledText = JSON.stringify(sampled.messages);
    expect(sampled.messages.length).toBeLessThanOrEqual(200);
    expect(sampled.hasMore).toBe(true);
    for (let turn = 0; turn < 30; turn++) {
      expect(sampledText).toContain(`PROMPT_${turn} investigate`);
      expect(sampledText).toContain(`SAY_${turn} narration`);
      expect(sampledText).toContain(`ERROR_${turn}_0`);
    }
  });

  it('keeps tool errors when many narrated turns exceed the turnAware limit', () => {
    const from = Date.parse('2026-06-17T00:00:00Z');
    const path = join(dir, 'claude-narrated-turns.jsonl');
    const lines: string[] = [];
    let clock = 0;
    const stamp = () => new Date(from + (++clock) * 1000).toISOString();
    for (let turn = 0; turn < 100; turn++) {
      lines.push(JSON.stringify({
        type: 'user', timestamp: stamp(), message: { role: 'user', content: `NARRATED_PROMPT_${turn} investigate` },
      }));
      lines.push(JSON.stringify({
        type: 'assistant', timestamp: stamp(),
        message: { role: 'assistant', content: [{ type: 'text', text: `NARRATION_${turn} looking at logs` }] },
      }));
      const id = `narrated_tool_${turn}`;
      lines.push(JSON.stringify({
        type: 'assistant', timestamp: stamp(),
        message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command: `echo ${turn}` } }] },
      }));
      lines.push(JSON.stringify({
        type: 'user', timestamp: stamp(),
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: true,
          content: `NARRATED_ERROR_${turn}` }] },
      }));
    }
    writeFileSync(path, lines.join('\n') + '\n', 'utf-8');
    resolvedPath = path;
    const q = { cliId: 'claude-code', sessionId: 'narrated-turns', cwd: '/tmp/project' };
    const activityWindow = { from, to: from + 10_000_000, contextTurns: 0 };
    const sampled = buildSafeInsightConversation(q, { limit: 200, turnAware: true, activityWindow });
    expect(sampled.messages.length).toBeLessThanOrEqual(200);
    const errorTurns = new Set(sampled.messages.filter(message => message.event?.status === 'error').map(message => message.turnIndex));
    const promptTurns = new Set(sampled.messages.filter(message => message.text?.startsWith('NARRATED_PROMPT_')).map(message => message.turnIndex));
    expect(errorTurns).toEqual(new Set(Array.from({ length: 100 }, (_, turn) => turn)));
    expect(promptTurns).toEqual(new Set(Array.from({ length: 100 }, (_, turn) => turn)));
  });

  it('prioritizes each turn\'s latest successful event before narration and older tail events', () => {
    const from = Date.parse('2026-06-17T00:00:00Z');
    const turnCount = 20;
    const eventCount = 20;
    const lines: string[] = [];
    let clock = 0;
    const stamp = () => new Date(from + (++clock) * 1000).toISOString();
    for (let turn = 0; turn < turnCount; turn++) {
      lines.push(JSON.stringify({ type: 'user', timestamp: stamp(), message: { role: 'user', content: `PROMPT_${turn}` } }));
      lines.push(JSON.stringify({
        type: 'assistant', timestamp: stamp(), message: { role: 'assistant', content: [{ type: 'text', text: `SAY_${turn}` }] },
      }));
      for (let event = 0; event < eventCount; event++) {
        const id = `tool_${turn}_${event}`;
        lines.push(JSON.stringify({
          type: 'assistant', timestamp: stamp(),
          message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command: `echo ${turn}-${event}` } }] },
        }));
        lines.push(JSON.stringify({
          type: 'user', timestamp: stamp(),
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: `RESULT_${turn}_${event}` }] },
        }));
      }
    }
    resolvedPath = join(dir, 'claude-successful-turns.jsonl');
    writeFileSync(resolvedPath, lines.join('\n') + '\n');
    const sampled = buildSafeInsightConversation(
      { cliId: 'claude-code', sessionId: 'successful-turns', cwd: '/tmp/project' },
      { limit: turnCount * 2, turnAware: true, activityWindow: { from, to: from + 10_000_000, contextTurns: 0 } },
    );
    const eventOutputs = sampled.messages.map(message => message.event?.evidence?.output?.text)
      .filter((text): text is string => typeof text === 'string');
    expect(new Set(eventOutputs)).toEqual(new Set(Array.from({ length: turnCount }, (_, turn) => `RESULT_${turn}_${eventCount - 1}`)));
    const promptTurns = new Set(sampled.messages.filter(message => message.text?.startsWith('PROMPT_')).map(message => message.turnIndex));
    expect(promptTurns).toEqual(new Set(Array.from({ length: turnCount }, (_, turn) => turn)));
  });

  it.each(['model response', 'tool result'])('includes an Antigravity turn active after local midnight (%s)', activity => {
    const from = Date.parse('2026-06-17T00:00:00+08:00');
    const entry = (offset: number, source: string, type: string, content: string) => ({
      created_at: new Date(from + offset).toISOString(), source, type, content, status: 'DONE',
    });
    resolvedPath = join(dir, 'antigravity-midnight.jsonl');
    resolvedKind = 'antigravity';
    const lines: Array<ReturnType<typeof entry> & { tool_calls?: Array<{ name: string; args: Record<string, string> }> }> = [
      entry(-30_000, 'USER_EXPLICIT', 'USER_INPUT', 'The previous turn.'),
      entry(-10_000, 'USER_EXPLICIT', 'USER_INPUT', 'Investigate the retry.'),
    ];
    if (activity === 'tool result') {
      lines.push({ ...entry(-3000, 'MODEL', 'PLANNER_RESPONSE', ''),
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"echo sample"' } }] });
      lines.push(entry(10_000, 'MODEL', 'RUN_COMMAND', 'sample'));
    } else lines.push(entry(10_000, 'MODEL', 'PLANNER_RESPONSE', 'Retry details.'));
    writeFileSync(resolvedPath, lines.map(line => JSON.stringify(line)).join('\n') + '\n');
    const { messages } = buildSafeInsightConversation({ cliId: 'antigravity', sessionId: 'fixture' },
      { activityWindow: { from, to: from + 30_000, contextTurns: 0 } });
    expect(messages.filter(message => message.role === 'user').map(({ text, turnAtMs }) => [text, turnAtMs]))
      .toEqual([['Investigate the retry.', from + 10_000]]);
  });

  it('supports Antigravity reports without leaking command secrets', () => {
    const path = join(dir, 'antigravity-report.jsonl');
    writeFileSync(path, [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-06-17T01:00:00Z',
        content: '<USER_REQUEST>run the failing test</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-06-17T01:00:01Z',
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"pnpm test --token sk-secret"' } }],
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'RUN_COMMAND',
        status: 'DONE',
        created_at: '2026-06-17T01:00:03Z',
        content: 'Created At: 2026-06-17T01:00:01Z Completed At: 2026-06-17T01:00:03Z Process exited with code 1',
      }),
    ].join('\n') + '\n', 'utf-8');
    resolvedKind = 'antigravity';
    resolvedPath = path;
    const report = buildSafeInsightReport({
      cliId: 'antigravity',
      sessionId: 's1',
      cwd: dir,
    }, { detail: 'spans', now: () => new Date('2026-06-17T02:00:00.000Z') });

    expect(report.status).toBe('ok');
    expect(report.spans?.[0]).toMatchObject({
      tool: 'Bash',
      status: 'error',
      intent: { kind: 'test', subject: 'pnpm test' },
      result: { category: 'test_failed', exitCode: 1 },
      evidence: {
        command: { text: 'pnpm test --token <redacted>', truncated: false },
      },
    });
    expect(JSON.stringify(report)).not.toContain('sk-secret');
  });

  it('keeps pure read/write imbalance visible without flagging the turn as attention-needed', () => {
    resolvedPath = writeClaudeReadWriteOnlyFixture();
    const report = buildSafeInsightReport({
      cliId: 'claude-code',
      sessionId: 's1',
      cwd: dir,
    }, { detail: 'spans', now: () => new Date('2026-06-17T02:00:00.000Z') });

    expect(report.spans).toHaveLength(1);
    expect(report.spans?.[0]).toMatchObject({
      tool: 'Edit',
      status: 'ok',
      tags: expect.arrayContaining(['read_write_imbalance', 'diagnostic']),
    });
    expect(report.diagnostics.find(d => d.id === 'low_read_write_ratio')).toMatchObject({
      kind: 'read_write_imbalance',
      targets: { spanIndexes: [0], turnIndexes: [0], tools: ['Edit'] },
    });
    expect(report.recommendations).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: 'add_read_pass_before_edit',
        diagnosticId: 'low_read_write_ratio',
      }),
    ]));
    expect(report.turnDiagnostics).toEqual([]);
    expect(report.turnTimeline).toEqual([
      expect.objectContaining({
        turnIndex: 0,
        severity: 'info',
        prompt: { text: 'make the small edit', truncated: false },
        headline: expect.objectContaining({ id: 'turn_normal' }),
        tags: expect.arrayContaining(['read_write_imbalance']),
      }),
    ]);
  });

  it('fails closed for unsupported CLIs and safe error text', () => {
    const report = buildSafeInsightReport({
      cliId: 'coco',
      sessionId: 's1',
      cwd: '/private/path',
    });

    expect(report.status).toBe('unsupported_cli');
    expect(report.spans).toBeUndefined();
    expect(report.error?.message).toBe('Insight is not available for this CLI yet.');
    expect(JSON.stringify(report)).not.toContain('/private/path');
  });

  it('builds a cross-session safe overview with aggregate suggestions', async () => {
    resolvedPath = writeClaudeFailureFixture(3);
    const overview = await buildSafeInsightOverview([
      {
        cliId: 'claude-code',
        sessionId: 's1',
        cwd: dir,
        title: 'first',
        botName: 'bot-a',
        lastMessageAt: 10,
      },
      {
        cliId: 'claude-code',
        sessionId: 's2',
        cwd: dir,
        title: 'second',
        botName: 'bot-b',
        lastMessageAt: 20,
      },
    ], { limit: 10, now: () => new Date('2026-06-17T02:00:00.000Z') });

    expect(overview.meta).toMatchObject({
      totalSessions: 2,
      returnedSessions: 2,
      analyzedSessions: 2,
      capped: false,
      limit: 10,
    });
    expect(overview.agg).toMatchObject({ totalSpans: 6, failedSpans: 6, slowSpans: 0 });
    expect(overview.topFailedTools[0]).toEqual({ tool: 'Bash', count: 6 });
    expect(overview.suggestions[0]).toMatchObject({ id: 'high_tool_failure', severity: 'bad', count: 2 });
    expect(overview.sessions.map(s => s.sessionId)).toEqual(['s2', 's1']);
    expect(JSON.stringify(overview)).not.toContain('sk-secret');
    expect(JSON.stringify(overview)).not.toContain('curl https://x.test');
  });

  it('gates scrubbed agent narration to detail=spans and omits it from detail=summary', () => {
    resolvedPath = writeClaudeNarrationFixture();

    const summary = buildSafeInsightReport({
      cliId: 'claude-code',
      sessionId: 's1',
      cwd: dir,
    }, { detail: 'summary', now: () => new Date('2026-06-17T02:00:00.000Z') });
    // narration never reaches the summary report (the /insight card + overview path)
    expect(JSON.stringify(summary)).not.toContain('Looking into it');
    expect(JSON.stringify(summary)).not.toContain('It does X');

    const spans = buildSafeInsightReport({
      cliId: 'claude-code',
      sessionId: 's1',
      cwd: dir,
    }, { detail: 'spans', now: () => new Date('2026-06-17T02:00:00.000Z') });
    const t0 = spans.turnTimeline.find(t => t.turnIndex === 0);
    expect(t0?.agentSay?.text).toContain('Looking into it');
    // a secret echoed in narration is scrubbed before it reaches the structure
    expect(JSON.stringify(spans.turnTimeline)).toContain('token=<redacted>');
    expect(JSON.stringify(spans.turnTimeline)).not.toContain('sk-abcdef1234567890');
  });

  it('does not resurrect a cap-trimmed span turn as an empty narration turn, but keeps genuinely tool-less turns', () => {
    // turn 0: a FAILING tool (high cap priority). turn 1: narration + a SUCCESS
    // tool (low priority → trimmed when maxSpans is small). turn 2: narration
    // only, no tool (genuinely tool-less).
    const path = join(dir, 'claude-cap.jsonl');
    writeFileSync(path, [
      JSON.stringify({ type: 'user', timestamp: '2026-06-17T01:00:00.000Z', message: { role: 'user', content: 't0' } }),
      JSON.stringify({ type: 'assistant', timestamp: '2026-06-17T01:00:01.000Z', message: { id: 'a0', role: 'assistant', content: [
        { type: 'tool_use', id: 'f0', name: 'Bash', input: { command: 'false' } },
      ] } }),
      JSON.stringify({ type: 'user', timestamp: '2026-06-17T01:00:02.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'f0', is_error: true, content: 'boom' }] } }),
      JSON.stringify({ type: 'user', timestamp: '2026-06-17T01:00:03.000Z', message: { role: 'user', content: 't1' } }),
      JSON.stringify({ type: 'assistant', timestamp: '2026-06-17T01:00:04.000Z', message: { id: 'a1', role: 'assistant', content: [
        { type: 'text', text: 'CAPPED_TURN_NARRATION' },
        { type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: '/x/y.ts' } },
      ] } }),
      JSON.stringify({ type: 'user', timestamp: '2026-06-17T01:00:05.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'r1', content: 'ok' }] } }),
      JSON.stringify({ type: 'user', timestamp: '2026-06-17T01:00:06.000Z', message: { role: 'user', content: 't2' } }),
      JSON.stringify({ type: 'assistant', timestamp: '2026-06-17T01:00:07.000Z', message: { id: 'a2', role: 'assistant', content: [
        { type: 'text', text: 'TOOLLESS_TURN_NARRATION' },
      ] } }),
    ].join('\n') + '\n', 'utf-8');
    resolvedPath = path;

    const report = buildSafeInsightReport({
      cliId: 'claude-code',
      sessionId: 's1',
      cwd: dir,
    }, { detail: 'spans', maxSpans: 1, now: () => new Date('2026-06-17T02:00:00.000Z') });

    const turnIndexes = report.turnTimeline.map(t => t.turnIndex);
    // turn 1 has a real span trimmed by the cap → must NOT become a phantom 0-op
    // turn, and its narration must not leak past the cap.
    expect(turnIndexes).not.toContain(1);
    expect(JSON.stringify(report.turnTimeline)).not.toContain('CAPPED_TURN_NARRATION');
    // turn 2 is genuinely tool-less → its narration still surfaces under the cap.
    expect(turnIndexes).toContain(2);
    const t2 = report.turnTimeline.find(t => t.turnIndex === 2);
    expect(t2?.agentSay?.text).toContain('TOOLLESS_TURN_NARRATION');
    expect(t2?.events).toEqual([]);
  });

  it('renders a tool-less narration turn in the conversation replay (turn with no span)', () => {
    resolvedPath = writeClaudeNarrationFixture();
    const convo = buildSafeInsightConversation({
      cliId: 'claude-code',
      sessionId: 's1',
      cwd: dir,
    }, { offset: 0, limit: 50 });

    // turn 1 ran no tool — its narration must still surface as an agent 'say'
    // message (text, no event). This is the regression the timeline union fixes.
    const turn1Say = convo.messages.find(m => m.turnIndex === 1 && m.role === 'agent' && !!m.text && !m.event);
    expect(turn1Say?.text).toContain('It does X');
    // and the narration on the tool-bearing turn 0 is present too
    const turn0Say = convo.messages.find(m => m.turnIndex === 0 && m.role === 'agent' && !!m.text && !m.event);
    expect(turn0Say?.text).toContain('Looking into it');
  });

  for (const tool of ['AskUserQuestion', 'ExitPlanMode']) {
    it(`counts ${tool} as an action but never as work-time or a slow span`, () => {
      resolvedPath = writeClaudeInteractiveWaitFixture(tool);
      const report = buildSafeInsightReport({
        cliId: 'claude-code',
        sessionId: 's1',
        cwd: dir,
      }, { detail: 'spans', now: () => new Date('2026-06-17T02:00:00.000Z') });

      // The action is counted...
      expect(report.agg.totalSpans).toBe(1);
      expect(report.agg.phase.discuss.count).toBe(1);
      // ...but the 119s spent waiting for the user is NOT work-time...
      expect(report.agg.phase.discuss.ms).toBe(0);
      // ...and never a slow span, even though 119s exceeds the 60s slow threshold.
      expect(report.agg.slowSpans).toBe(0);
      expect(report.suggestions.find(s => s.id === 'slow_span')).toBeUndefined();
      expect(report.diagnostics.find(d => d.id === 'slow_span')).toBeUndefined();
      expect(report.spans?.[0]?.tags ?? []).not.toContain('slow');
      // ...so the wait-only turn yields no attention diagnostic at all (its
      // measured duration is 0 — without the exclusion it would be flagged
      // turn_has_slow_spans, since 119s exceeds the threshold).
      expect(report.turnDiagnostics).toEqual([]);
      // ...and the detail-view timeline metric for that turn also excludes the
      // wait (buildTurnTimeline falls back to metricsForTimeline when there is
      // no diagnostic — that path must exclude interactive-wait tools too).
      expect(report.turnTimeline?.[0]?.metrics.durationMs).toBe(0);
    });
  }

  it('does not bucket planning tools (TodoWrite/TodoRead) as edit/research', () => {
    resolvedPath = writeClaudePlanningFixture();
    const report = buildSafeInsightReport({
      cliId: 'claude-code',
      sessionId: 's1',
      cwd: dir,
    }, { detail: 'summary', now: () => new Date('2026-06-17T02:00:00.000Z') });

    expect(report.status).toBe('ok');
    // 2 Read → research; 1 Edit → edit; TodoWrite + TodoRead → discuss (NOT
    // edit/research). Without the fix TodoWrite would land in edit and TodoRead
    // in research, deflating the ratio from 2.0 to 1.5.
    expect(report.agg.phase.research.count).toBe(2);
    expect(report.agg.phase.edit.count).toBe(1);
    expect(report.agg.phase.discuss.count).toBe(2);
    expect(report.agg.readWriteRatio).toBe(2);
  });

  it('does not count user-rejected tool uses as failures', () => {
    resolvedPath = writeClaudeRejectionFixture();
    const report = buildSafeInsightReport({
      cliId: 'claude-code',
      sessionId: 's1',
      cwd: dir,
    }, { detail: 'spans', now: () => new Date('2026-06-17T02:00:00.000Z') });

    expect(report.status).toBe('ok');
    expect(report.agg.totalSpans).toBe(3);
    // Only the genuine Bash error counts; the two user-rejections (Edit + AskUserQuestion) do not.
    expect(report.agg.failedSpans).toBe(1);
    expect(report.agg.failByTool).toEqual({ Bash: 1 });
    // The rejected spans are recorded as non-error outcomes.
    const byTool = Object.fromEntries((report.spans ?? []).map(s => [s.tool, s.status]));
    expect(byTool.Bash).toBe('error');
    expect(byTool.Edit).toBe('ok');
    expect(byTool.AskUserQuestion).toBe('ok');
  });

  it('pools the cross-session read/write ratio instead of averaging per-session ratios', async () => {
    // Session A: 4 reads / 1 edit (ratio 4.0); Session B: 1 read / 4 edits (ratio 0.25).
    // Mean of per-session ratios = 2.13; pooled Σread/Σedit = 5/5 = 1.0. We want pooled.
    resolvedPaths = {
      sa: writeClaudeRwFixture('a', 4, 1),
      sb: writeClaudeRwFixture('b', 1, 4),
    };
    const overview = await buildSafeInsightOverview([
      { cliId: 'claude-code', sessionId: 'sa', cwd: dir, title: 'a', lastMessageAt: 20 },
      { cliId: 'claude-code', sessionId: 'sb', cwd: dir, title: 'b', lastMessageAt: 10 },
    ], { limit: 10, now: () => new Date('2026-06-17T02:00:00.000Z') });

    expect(overview.agg.phase.research.count).toBe(5);
    expect(overview.agg.phase.edit.count).toBe(5);
    expect(overview.agg.readWriteRatio).toBe(1);
  });
});

describe('buildSubagentLanes', () => {
  const MAX_SUBAGENTS = 40;
  function writeSubagentFiles(sessionId: string, n: number): string {
    const subdir = join(dir, sessionId, 'subagents');
    mkdirSync(subdir, { recursive: true });
    for (let i = 0; i < n; i++) {
      writeFileSync(join(subdir, `agent-${i}.jsonl`), '{}\n', 'utf-8');
      writeFileSync(join(subdir, `agent-${i}.meta.json`), JSON.stringify({ agentType: 'Explore', description: `task ${i}` }), 'utf-8');
    }
    return join(dir, `${sessionId}.jsonl`);
  }

  it('parses at most MAX_SUBAGENTS transcripts even when the dir holds far more', () => {
    const mainPath = writeSubagentFiles('many', 50);
    let calls = 0;
    // The cap is applied to the candidate set BEFORE parsing, so a session with
    // hundreds of sub-agent files can't trigger hundreds of full parses.
    const lanes = buildSubagentLanes(mainPath, p => { calls++; expect(p).toContain('subagents'); return { spans: [] }; });
    expect(calls).toBe(MAX_SUBAGENTS);
    expect(lanes.length).toBe(MAX_SUBAGENTS);
  });

  it('returns [] (and never parses) when there is no subagents dir', () => {
    const lanes = buildSubagentLanes(join(dir, 'nope.jsonl'), () => { throw new Error('should not parse'); });
    expect(lanes).toEqual([]);
  });

  it('rolls up phase/reads/edits/runs/failures/duration and safe-projects the meta', () => {
    const mainPath = writeSubagentFiles('one', 1);
    const lanes = buildSubagentLanes(mainPath, () => ({ spans: [
      { phase: 'research', tool: 'Read', status: 'ok', durationMs: 10 },
      { phase: 'edit', tool: 'Edit', status: 'error', durationMs: 20 },
      { phase: 'run', tool: 'Bash', status: 'ok' },
      // Interactive-wait tool: counted as an action but its wall-clock is excluded.
      { phase: 'discuss', tool: 'AskUserQuestion', status: 'ok', durationMs: 99999 },
    ] }));
    expect(lanes.length).toBe(1);
    expect(lanes[0]!.reads).toBe(1);
    expect(lanes[0]!.edits).toBe(1);
    expect(lanes[0]!.runs).toBe(1);
    expect(lanes[0]!.failures).toBe(1);
    expect(lanes[0]!.durationMs).toBe(30);
    expect(lanes[0]!.agentType).toBe('Explore');
    expect(lanes[0]!.task?.text).toContain('task');
  });
});
