import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isInteractiveWaitTool, phaseForTool } from '../src/services/insight/classify.js';
import {
  __resetInsightReportCacheForTest,
  buildSafeInsightReport,
} from '../src/services/insight/report.js';
import { __resetTranscriptResolverCacheForTest } from '../src/services/transcript-resolver.js';

const NOW = () => new Date('2026-06-17T02:00:00.000Z');
const TEST_APP_ID = 'cli_e2e_insight_classify';

let rootDir = '';
let workspaceDir = '';
let prevCodexHome: string | undefined;
let prevSessionDataDir: string | undefined;

beforeEach(() => {
  rootDir = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-insight-classify-e2e-')));
  workspaceDir = join(rootDir, 'workspace');
  mkdirSync(workspaceDir, { recursive: true });
  prevCodexHome = process.env.CODEX_HOME;
  prevSessionDataDir = process.env.SESSION_DATA_DIR;
  process.env.CODEX_HOME = join(rootDir, 'codex-home');
  process.env.SESSION_DATA_DIR = join(rootDir, 'sessions');
  __resetTranscriptResolverCacheForTest();
  __resetInsightReportCacheForTest();
});

afterEach(() => {
  if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = prevCodexHome;
  if (prevSessionDataDir === undefined) delete process.env.SESSION_DATA_DIR;
  else process.env.SESSION_DATA_DIR = prevSessionDataDir;
  __resetTranscriptResolverCacheForTest();
  __resetInsightReportCacheForTest();
  if (rootDir) rmSync(rootDir, { recursive: true, force: true });
});

function writeCodexRollout(sessionUuid: string, entries: unknown[]): string {
  const rolloutDir = join(rootDir, 'codex-home', 'sessions', '2026', '06', '17');
  mkdirSync(rolloutDir, { recursive: true });
  const filePath = join(rolloutDir, `rollout-2026-06-17T01-00-00-${sessionUuid}.jsonl`);
  const header = {
    type: 'session_meta',
    timestamp: '2026-06-17T01:00:00.000Z',
    payload: { id: sessionUuid, cwd: workspaceDir },
  };
  writeFileSync(
    filePath,
    [header, ...entries].map(entry => JSON.stringify(entry)).join('\n') + '\n',
    'utf-8',
  );
  return filePath;
}

function writeClaudeTranscript(sessionId: string, entries: unknown[]): string {
  const projectKey = realpathSync(workspaceDir).replace(/[^A-Za-z0-9-]/g, '-');
  const projectDir = join(rootDir, 'bots', TEST_APP_ID, 'claude', 'projects', projectKey);
  mkdirSync(projectDir, { recursive: true });
  const filePath = join(projectDir, `${sessionId}.jsonl`);
  writeFileSync(
    filePath,
    entries.map(entry => JSON.stringify(entry)).join('\n') + '\n',
    'utf-8',
  );
  return filePath;
}

describe('insight classification end-to-end transcript replay', () => {
  it('classifies Codex write_stdin as run and excludes 90s request_user_input from slow spans', () => {
    const sessionUuid = '11111111-2222-4333-8444-555555555555';
    const patch = [
      '*** Begin Patch',
      '*** Update File: src/app.ts',
      '@@',
      '-const ready = false;',
      '+const ready = true;',
      '+export { ready };',
      '*** End Patch',
    ].join('\n');

    writeCodexRollout(sessionUuid, [
      {
        type: 'event_msg',
        timestamp: '2026-06-17T01:00:00.000Z',
        payload: { type: 'user_message', message: 'inspect app, run interactive test, ask target, and patch' },
      },
      {
        type: 'response_item',
        timestamp: '2026-06-17T01:00:01.000Z',
        payload: {
          type: 'function_call',
          call_id: 'read-1',
          name: 'read_file',
          arguments: JSON.stringify({ file_path: join(workspaceDir, 'src/app.ts') }),
        },
      },
      {
        type: 'response_item',
        timestamp: '2026-06-17T01:00:02.000Z',
        payload: { type: 'function_call_output', call_id: 'read-1', output: 'const ready = false;' },
      },
      {
        type: 'response_item',
        timestamp: '2026-06-17T01:00:03.000Z',
        payload: {
          type: 'function_call',
          call_id: 'exec-1',
          name: 'exec_command',
          arguments: JSON.stringify({ cmd: 'npm test' }),
        },
      },
      {
        type: 'response_item',
        timestamp: '2026-06-17T01:00:05.000Z',
        payload: {
          type: 'function_call_output',
          call_id: 'exec-1',
          output: 'Wall time: 2s\nProceed? [y/N]',
        },
      },
      {
        type: 'response_item',
        timestamp: '2026-06-17T01:00:06.000Z',
        payload: {
          type: 'function_call',
          call_id: 'stdin-1',
          name: 'write_stdin',
          arguments: JSON.stringify({ session_id: 42, chars: 'y\n' }),
        },
      },
      {
        type: 'response_item',
        timestamp: '2026-06-17T01:00:07.000Z',
        payload: {
          type: 'function_call_output',
          call_id: 'stdin-1',
          output: 'Wall time: 1s\nProcess exited with code 0\nAll tests passed',
        },
      },
      {
        type: 'response_item',
        timestamp: '2026-06-17T01:00:10.000Z',
        payload: {
          type: 'function_call',
          call_id: 'ask-1',
          name: 'request_user_input',
          arguments: JSON.stringify({
            questions: [{ id: 'target', question: 'Apply patch to src/app.ts?' }],
          }),
        },
      },
      {
        type: 'response_item',
        timestamp: '2026-06-17T01:01:40.000Z',
        payload: {
          type: 'function_call_output',
          call_id: 'ask-1',
          output: JSON.stringify({ answers: { target: { answers: ['yes'] } } }),
        },
      },
      {
        type: 'response_item',
        timestamp: '2026-06-17T01:01:41.000Z',
        payload: {
          type: 'custom_tool_call',
          call_id: 'patch-1',
          name: 'apply_patch',
          input: patch,
        },
      },
      {
        type: 'event_msg',
        timestamp: '2026-06-17T01:01:42.000Z',
        payload: { type: 'patch_apply_end', call_id: 'patch-1', success: true },
      },
    ]);

    const report = buildSafeInsightReport(
      { cliId: 'codex', sessionId: sessionUuid, cliSessionId: sessionUuid, cwd: workspaceDir },
      { detail: 'spans', now: NOW },
    );

    expect(report.status).toBe('ok');
    expect(report.agg.totalSpans).toBe(5);

    // write_stdin lands in 'run' alongside exec_command, never in 'edit'
    expect(report.agg.phase.run.count).toBe(2);
    expect(report.agg.phase.edit.count).toBe(1);
    expect(report.agg.phase.research.count).toBe(1);
    expect(report.agg.phase.discuss.count).toBe(1);
    expect(report.agg.readWriteRatio).toBe(1);
    expect(report.diagnostics.find(d => d.id === 'low_read_write_ratio')).toBeUndefined();

    const stdinSpan = report.spans?.find(s => s.tool === 'write_stdin');
    expect(stdinSpan).toMatchObject({
      tool: 'write_stdin',
      phase: 'run',
      status: 'ok',
      inputSummary: 'shell command',
    });

    // fileChanges reflects only real file reads/edits (src/app.ts: 1 read, 1 edit)
    expect(report.workSummary?.fileChanges).toEqual([
      expect.objectContaining({
        path: 'src/app.ts',
        reads: 1,
        edits: 1,
      }),
    ]);

    // commandsRun keeps the real shell command, but write_stdin's keystroke
    // payload ({ session_id, chars }) is not a command and must not be projected
    // as raw JSON command evidence (chars can contain typed secrets).
    const commandTexts = (report.workSummary?.commandsRun ?? []).map(row => row.command.text);
    expect(commandTexts).toContain('npm test');
    expect(commandTexts.some(text => text.includes('session_id') || text.includes('chars'))).toBe(false);

    // 90s request_user_input human wait is counted as an action, never work-time or slow span
    expect(report.agg.phase.discuss.ms).toBe(0);
    expect(report.agg.slowSpans).toBe(0);
    expect(report.diagnostics.find(d => d.id === 'slow_span')).toBeUndefined();
    expect(report.suggestions.find(s => s.id === 'slow_span')).toBeUndefined();
    expect(report.turnDiagnostics).toEqual([]);
    const askSpan = report.spans?.find(s => s.tool === 'request_user_input');
    expect(askSpan).toMatchObject({ tool: 'request_user_input', phase: 'discuss', status: 'ok' });
    expect(askSpan?.tags ?? []).not.toContain('slow');
    // 1s read + 2s exec + 1s write_stdin + 1s patch = 5s (90s wait excluded)
    expect(report.turnTimeline[0]?.metrics).toEqual({
      reads: 1,
      edits: 1,
      runs: 2,
      failures: 0,
      durationMs: 5000,
    });
  });

  it('excludes Codex experimental_request_user_input from slow-span anomalies and work-time', () => {
    const sessionUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    writeCodexRollout(sessionUuid, [
      {
        type: 'event_msg',
        timestamp: '2026-06-17T01:00:00.000Z',
        payload: { type: 'user_message', message: 'confirm rollout plan' },
      },
      {
        type: 'response_item',
        timestamp: '2026-06-17T01:00:01.000Z',
        payload: {
          type: 'function_call',
          call_id: 'exp-ask-1',
          name: 'experimental_request_user_input',
          arguments: JSON.stringify({ questions: [{ id: 'confirm', question: 'Continue?' }] }),
        },
      },
      {
        type: 'response_item',
        timestamp: '2026-06-17T01:01:21.000Z',
        payload: {
          type: 'function_call_output',
          call_id: 'exp-ask-1',
          output: JSON.stringify({ answers: { confirm: { answers: ['yes'] } } }),
        },
      },
    ]);

    const report = buildSafeInsightReport(
      { cliId: 'codex', sessionId: sessionUuid, cliSessionId: sessionUuid, cwd: workspaceDir },
      { detail: 'spans', now: NOW },
    );

    expect(report.status).toBe('ok');
    expect(report.agg.totalSpans).toBe(1);
    expect(report.agg.phase.discuss).toEqual({ count: 1, ms: 0 });
    expect(report.agg.slowSpans).toBe(0);
    expect(report.diagnostics.find(d => d.id === 'slow_span')).toBeUndefined();
    expect(report.turnDiagnostics).toEqual([]);
    expect(report.turnTimeline[0]?.metrics.durationMs).toBe(0);
  });

  it('classifies Claude built-in Task* bookkeeping tools as discuss while preserving genuine Task delegation', () => {
    const sessionId = 'claude-task-bookkeeping-e2e';
    const toolCalls: Array<{ id: string; name: string; input: Record<string, unknown> }> = [
      { id: 'u1', name: 'Read', input: { file_path: join(workspaceDir, 'src/index.ts') } },
      { id: 'u2', name: 'TaskCreate', input: { subject: 'Audit module', description: 'Check phase mapping' } },
      { id: 'u3', name: 'TaskList', input: {} },
      { id: 'u4', name: 'TaskGet', input: { taskId: '1' } },
      { id: 'u5', name: 'TaskUpdate', input: { taskId: '1', status: 'in_progress' } },
      { id: 'u6', name: 'Task', input: { description: 'Explore callers', subagent_type: 'Explore' } },
      { id: 'u7', name: 'TaskOutput', input: { task_id: 'bg-1', block: false } },
      { id: 'u8', name: 'TaskStop', input: { task_id: 'bg-1' } },
      { id: 'u9', name: 'Edit', input: { file_path: join(workspaceDir, 'src/index.ts'), old_string: 'a', new_string: 'b' } },
    ];

    const entries: unknown[] = [
      {
        type: 'user',
        timestamp: '2026-06-17T01:00:00.000Z',
        message: { role: 'user', content: 'track tasks and delegate exploration' },
      },
    ];
    toolCalls.forEach((call, index) => {
      const startSec = String(index * 2 + 1).padStart(2, '0');
      const endSec = String(index * 2 + 2).padStart(2, '0');
      entries.push({
        type: 'assistant',
        timestamp: `2026-06-17T01:00:${startSec}.000Z`,
        message: {
          id: `msg-${index}`,
          role: 'assistant',
          content: [{ type: 'tool_use', id: call.id, name: call.name, input: call.input }],
        },
      });
      entries.push({
        type: 'user',
        timestamp: `2026-06-17T01:00:${endSec}.000Z`,
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: call.id, content: 'ok' }],
        },
      });
    });

    writeClaudeTranscript(sessionId, entries);

    const report = buildSafeInsightReport(
      { cliId: 'claude-code', sessionId, larkAppId: TEST_APP_ID, cwd: workspaceDir },
      { detail: 'spans', now: NOW },
    );

    expect(report.status).toBe('ok');
    expect(report.agg.totalSpans).toBe(9);
    // 1 Read -> research (TaskList must NOT inflate research)
    expect(report.agg.phase.research.count).toBe(1);
    // 1 Edit -> edit
    expect(report.agg.phase.edit.count).toBe(1);
    // Only the single real Task subagent call -> delegate
    expect(report.agg.phase.delegate.count).toBe(1);
    // All 6 Task* bookkeeping tools -> discuss
    expect(report.agg.phase.discuss.count).toBe(6);
    expect(report.agg.readWriteRatio).toBe(1);

    const phaseByTool = Object.fromEntries((report.spans ?? []).map(s => [s.tool, s.phase]));
    expect(phaseByTool).toEqual({
      Read: 'research',
      Edit: 'edit',
      Task: 'delegate',
      TaskCreate: 'discuss',
      TaskUpdate: 'discuss',
      TaskList: 'discuss',
      TaskGet: 'discuss',
      TaskStop: 'discuss',
      TaskOutput: 'discuss',
    });

    const realTaskSpan = report.spans?.find(s => s.tool === 'Task');
    expect(realTaskSpan).toMatchObject({
      tool: 'Task',
      phase: 'delegate',
      inputSummary: 'agent task',
      intent: { kind: 'delegate', subject: 'agent task' },
    });
  });

  it('preserves delegation tools and interactive-wait coverage across supported CLIs', () => {
    for (const tool of ['Task', 'Agent', 'spawn_agent', 'wait_agent', 'invoke_subagent', 'run_workflow']) {
      expect(phaseForTool(tool)).toBe('delegate');
    }
    for (const tool of [
      'AskUserQuestion',
      'ExitPlanMode',
      'request_user_input',
      'experimental_request_user_input',
      'ask_question',
      'ask_user_question',
      'ask_user',
      'exit_plan_mode',
    ]) {
      expect(isInteractiveWaitTool(tool)).toBe(true);
    }
    // Non-blocking async question tool must NOT be treated as a blocking human wait
    expect(isInteractiveWaitTool('request_user_input_async')).toBe(false);
    expect(isInteractiveWaitTool('write_stdin')).toBe(false);
    expect(isInteractiveWaitTool('exec_command')).toBe(false);
  });

  it('classifies every Task bookkeeping spelling (camelCase and snake_case) as discuss', () => {
    // The classifier normalizes CamelCase by lowercasing with no separator, so the
    // PascalCase and snake_case spellings are distinct ids; both must be pinned.
    const bookkeeping = [
      'TaskCreate', 'taskcreate', 'task_create',
      'TaskUpdate', 'taskupdate', 'task_update',
      'TaskList', 'tasklist', 'task_list',
      'TaskGet', 'taskget', 'task_get',
      'TaskStop', 'taskstop', 'task_stop',
      'TaskOutput', 'taskoutput', 'task_output',
    ];
    for (const tool of bookkeeping) {
      expect(phaseForTool(tool), tool).toBe('discuss');
    }
    // Genuine subagent delegation must remain delegate for every spelling.
    for (const tool of ['Task', 'task', 'Agent', 'agent']) {
      expect(phaseForTool(tool), tool).toBe('delegate');
    }
  });

  it('does not project write_stdin keystroke chars (possible typed secrets) into evidence or commandsRun', () => {
    const secret = 'PR5168_TYPED_SECRET_7f3a9c21';
    const sessionUuid = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
    writeCodexRollout(sessionUuid, [
      {
        type: 'response_item',
        timestamp: '2026-06-17T01:00:06.000Z',
        payload: {
          type: 'function_call',
          call_id: 'stdin-secret',
          name: 'write_stdin',
          arguments: JSON.stringify({ session_id: 7, chars: `${secret}\n` }),
        },
      },
      {
        type: 'response_item',
        timestamp: '2026-06-17T01:00:07.000Z',
        payload: {
          type: 'function_call_output',
          call_id: 'stdin-secret',
          output: 'Wall time: 1s\nProcess exited with code 0',
        },
      },
    ]);

    const report = buildSafeInsightReport(
      { cliId: 'codex', sessionId: sessionUuid, cliSessionId: sessionUuid, cwd: workspaceDir },
      { detail: 'spans', now: NOW },
    );
    expect(report.status).toBe('ok');

    // The classification fix must survive: write_stdin stays a run-phase action.
    const stdinSpan = report.spans?.find(s => s.tool === 'write_stdin');
    expect(stdinSpan).toMatchObject({ tool: 'write_stdin', phase: 'run' });
    expect(report.agg.phase.run.count).toBe(1);

    // The raw keystroke payload must not reach ANY serialized report path:
    // span evidence, detail mirror, commandsRun, or turn-timeline events.
    expect(JSON.stringify(report)).not.toContain(secret);
    expect(stdinSpan?.evidence?.command).toBeUndefined();
    expect(report.workSummary?.commandsRun ?? []).toHaveLength(0);
    const commandTexts = (report.workSummary?.commandsRun ?? []).map(row => row.command.text);
    expect(commandTexts.some(text => text.includes('chars') || text.includes('session_id'))).toBe(false);
  });
});
