import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseQoderInsight } from '../src/services/insight/qoder-span-reader.js';
import {
  __resetInsightReportCacheForTest,
  buildSafeInsightConversation,
  buildSafeInsightOverview,
  buildSafeInsightReport,
  buildSafeInsightTurnDetail,
} from '../src/services/insight/report.js';
import {
  __resetQoderUsageCacheForTest,
  qoderProjectSlug,
} from '../src/services/qoder-usage.js';
import {
  __resetTranscriptResolverCacheForTest,
  resolveSessionTranscriptPath,
} from '../src/services/transcript-resolver.js';
import { cliCounts, toRecord } from '../src/dashboard/web/insights.js';

const NOW = () => new Date('2026-12-14T18:00:00.000Z');
const IS_POSIX = process.platform === 'linux' || process.platform === 'darwin';
const FIFO_BUDGET_MS = 2_000;
const APP_ID = 'cli_qoder_insight_e2e_001';

let rootDir = '';
let qoderConfigDir = '';
let workspaceDir = '';
let botsRoot = '';
let prevQoderConfigDir: string | undefined;
let prevSessionDataDir: string | undefined;

beforeEach(() => {
  rootDir = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-insight-qoder-')));
  qoderConfigDir = join(rootDir, 'qoder-config');
  workspaceDir = join(rootDir, 'workspace');
  botsRoot = join(rootDir, 'botmux-home', 'bots');
  mkdirSync(qoderConfigDir, { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });
  mkdirSync(botsRoot, { recursive: true });

  prevQoderConfigDir = process.env.QODER_CONFIG_DIR;
  prevSessionDataDir = process.env.SESSION_DATA_DIR;
  process.env.QODER_CONFIG_DIR = qoderConfigDir;
  process.env.SESSION_DATA_DIR = join(rootDir, 'botmux-home', 'data');

  __resetTranscriptResolverCacheForTest();
  __resetQoderUsageCacheForTest();
  __resetInsightReportCacheForTest();
});

afterEach(() => {
  __resetTranscriptResolverCacheForTest();
  __resetQoderUsageCacheForTest();
  __resetInsightReportCacheForTest();

  if (prevQoderConfigDir === undefined) delete process.env.QODER_CONFIG_DIR;
  else process.env.QODER_CONFIG_DIR = prevQoderConfigDir;
  if (prevSessionDataDir === undefined) delete process.env.SESSION_DATA_DIR;
  else process.env.SESSION_DATA_DIR = prevSessionDataDir;

  if (rootDir) rmSync(rootDir, { recursive: true, force: true });
});

function writeQoderTranscript(
  sessionId: string,
  entries: Array<Record<string, unknown> | string>,
  opts: { baseConfigDir?: string; cwd?: string; trailingNewline?: boolean } = {},
): string {
  const cfgDir = opts.baseConfigDir ?? qoderConfigDir;
  const slug = qoderProjectSlug(opts.cwd ?? workspaceDir);
  const projectDir = join(cfgDir, 'projects', slug);
  mkdirSync(projectDir, { recursive: true });
  const filePath = join(projectDir, `${sessionId}.jsonl`);
  const body = entries
    .map(entry => (typeof entry === 'string' ? entry : JSON.stringify(entry)))
    .join('\n') + (opts.trailingNewline === false ? '' : '\n');
  writeFileSync(filePath, body, 'utf8');
  return filePath;
}

function writeBotHomeQoderTranscript(
  sessionId: string,
  entries: Array<Record<string, unknown> | string>,
): string {
  const botQoderDir = join(botsRoot, APP_ID, 'qoder');
  return writeQoderTranscript(sessionId, entries, { baseConfigDir: botQoderDir });
}

describe('parseQoderInsight & full Qoder CLI Insight pipeline', () => {
  it('parses turns, all 5 phases, durations, failures, interactive wait, compaction, usage, narration, and redaction E2E', async () => {
    const sid = 'qoder-sess-e2e-001';
    const appFile = join(workspaceDir, 'src', 'app.ts');
    const helperFile = join(workspaceDir, 'src', 'helper.ts');
    const secretOutsideFile = '/private/tenant/credentials.env';

    const filePath = writeQoderTranscript(sid, [
      {
        type: 'runtime-config',
        model: 'claude-sonnet-4',
        reasoningEffort: 'high',
        contextWindow: 200000,
        timestamp: Date.parse('2026-12-14T10:00:00.000Z'),
      },
      // Internal metadata / local slash command / compact summary noise — must NOT become turns
      {
        type: 'user',
        isMeta: true,
        timestamp: '2026-12-14T10:00:00.500Z',
        message: { role: 'user', content: 'System caveat metadata' },
      },
      {
        type: 'user',
        timestamp: '2026-12-14T10:00:00.800Z',
        message: { role: 'user', content: '<command-name>/status</command-name>' },
      },
      // Sidechain record — must be completely ignored
      {
        type: 'assistant',
        isSidechain: true,
        timestamp: '2026-12-14T10:00:00.900Z',
        message: {
          id: 'msg-sidechain',
          role: 'assistant',
          content: [
            { type: 'text', text: 'sidechain-secret-text' },
            { type: 'tool_use', id: 'tu-side', name: 'Bash', input: { command: 'rm -rf /tmp/side' } },
          ],
          usage: { input_tokens: 99999, output_tokens: 9999 },
        },
      },
      // Turn 0: Human prompt with botmux envelope & secret
      {
        type: 'user',
        cwd: workspaceDir,
        timestamp: '2026-12-14T10:00:01.000Z',
        message: {
          role: 'user',
          content: [
            '<botmux_reminder>internal reminder</botmux_reminder>',
            '<sender type="user" open_id="ou_private_user_999" name="Alice" />',
            '<user_message>Inspect src/app.ts and fix tests with api_key=sk-supersecret123456</user_message>',
          ].join('\n'),
        },
      },
      // Streaming assistant block 1: thinking (must be excluded) + initial usage
      {
        type: 'assistant',
        timestamp: '2026-12-14T10:00:02.000Z',
        message: {
          id: 'msg-t0-1',
          role: 'assistant',
          model: '<synthetic>',
          stop_reason: null,
          content: [
            { type: 'thinking', thinking: 'private chain of thought sk-hiddenreason987654' },
          ],
          usage: {
            input_tokens: 1200,
            output_tokens: 25,
            cache_read_input_tokens: 300,
            cache_creation_input_tokens: 500,
          },
        },
      },
      // Streaming assistant block 2: same message.id with final usage + narration + research/edit/discuss/delegate tool calls
      {
        type: 'assistant',
        timestamp: '2026-12-14T10:00:03.000Z',
        message: {
          id: 'msg-t0-1',
          role: 'assistant',
          model: 'claude-sonnet-4',
          stop_reason: 'tool_use',
          content: [
            { type: 'text', text: 'Checking app.ts now; noticed TOKEN=topsecretvalue99 in config.' },
            { type: 'tool_use', id: 'tu-read', name: 'Read', input: { file_path: appFile } },
            { type: 'tool_use', id: 'tu-grep', name: 'Grep', input: { path: helperFile, pattern: 'export' } },
            {
              type: 'tool_use',
              id: 'tu-edit',
              name: 'Edit',
              input: {
                file_path: appFile,
                old_string: 'const ok = false;',
                new_string: 'const ok = true;\nexport { ok };',
              },
            },
            {
              type: 'tool_use',
              id: 'tu-todo',
              name: 'TodoWrite',
              input: JSON.stringify({ todos: [{ content: 'Fix tests', status: 'in_progress' }] }),
            },
            {
              type: 'tool_use',
              id: 'tu-task-create',
              name: 'TaskCreate',
              input: { subject: 'Verify regression suite' },
            },
            {
              type: 'tool_use',
              id: 'tu-delegate',
              name: 'Task',
              input: { description: 'Explore helper callers' },
            },
            {
              type: 'tool_use',
              id: 'tu-ask',
              name: 'AskUserQuestion',
              input: { question: 'Proceed with migration?' },
            },
          ],
          usage: {
            input_tokens: 1200,
            output_tokens: 180,
            cache_read_input_tokens: 300,
            cache_creation_input_tokens: 500,
            request_id: 'req-t0-1',
          },
        },
      },
      // Tool results for research / edit / discuss / delegate
      {
        type: 'user',
        timestamp: '2026-12-14T10:00:05.000Z',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tu-read', content: [{ type: 'text', text: 'const ok = false;' }] },
            { type: 'tool_result', tool_use_id: 'tu-grep', content: 'src/helper.ts:1:export const x = 1;' },
            { type: 'tool_result', tool_use_id: 'tu-edit', content: 'File updated' },
            { type: 'tool_result', tool_use_id: 'tu-todo', content: 'Todos updated' },
            { type: 'tool_result', tool_use_id: 'tu-task-create', content: 'Task #1 created' },
            { type: 'tool_result', tool_use_id: 'tu-delegate', content: 'Subagent finished' },
          ],
        },
      },
      // Interactive wait tool finishes 120s later — MUST NOT count as slow span or discuss work time
      {
        type: 'user',
        timestamp: '2026-12-14T10:02:03.000Z',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tu-ask', content: 'Yes, proceed.' },
          ],
        },
      },
      // Compaction boundary + compact summary (summary must NOT create a bogus user turn)
      {
        type: 'system',
        subtype: 'compact_boundary',
        timestamp: '2026-12-14T10:02:04.000Z',
        compactMetadata: { trigger: 'auto' },
      },
      {
        type: 'user',
        isCompactSummary: true,
        timestamp: '2026-12-14T10:02:05.000Z',
        message: { role: 'user', content: 'Compacted summary context' },
      },
      // Turn 1: A2A prompt + slow failing shell command + user-rejected edit (not a tool failure)
      {
        type: 'user',
        timestamp: '2026-12-14T10:03:00.000Z',
        message: {
          role: 'user',
          content: [
            '<sender type="bot" open_id="ou_bot_hidden" name="reviewer-bot" />',
            '<user_message>Run pnpm test and check credentials file</user_message>',
          ].join('\n'),
        },
      },
      {
        type: 'assistant',
        timestamp: '2026-12-14T10:03:01.000Z',
        message: {
          id: 'msg-t1-1',
          role: 'assistant',
          model: 'claude-sonnet-4',
          content: [
            { type: 'text', text: 'Running test suite now.' },
            {
              type: 'tool_use',
              id: 'tu-bash-fail',
              name: 'Bash',
              input: JSON.stringify({ command: 'pnpm test --token sk-cmdsecret999999' }),
            },
            {
              type: 'tool_use',
              id: 'tu-secret-read',
              name: 'Read',
              input: { file_path: secretOutsideFile },
            },
            {
              type: 'tool_use',
              id: 'tu-rejected',
              name: 'Edit',
              input: { file_path: helperFile, old_string: 'a', new_string: 'b' },
            },
          ],
          usage: {
            input_tokens: 2000,
            output_tokens: 100,
            cache_read_input_tokens: 1000,
            cache_creation_input_tokens: 0,
          },
        },
      },
      // Fast tool results for Read & user-rejected Edit (2s)
      {
        type: 'user',
        timestamp: '2026-12-14T10:03:03.000Z',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tu-secret-read',
              content: 'ok',
            },
            {
              type: 'tool_result',
              tool_use_id: 'tu-rejected',
              is_error: true,
              content: "The user doesn't want to proceed with this tool use.",
            },
          ],
        },
      },
      // Bash fails after 75s with exit code 1 & secret in output
      {
        type: 'user',
        timestamp: '2026-12-14T10:04:16.000Z',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tu-bash-fail',
              is_error: true,
              content: 'FAIL test/app.test.ts\nOPENAI_API_KEY=sk-outputsecret777777\nProcess exited with code 1',
            },
          ],
        },
      },
      // API error assistant record must NOT pollute agent narration
      {
        type: 'assistant',
        isApiErrorMessage: true,
        timestamp: '2026-12-14T10:04:17.000Z',
        message: {
          id: 'msg-err',
          role: 'assistant',
          content: [{ type: 'text', text: 'API Error: transient 503' }],
        },
      },
      // Interrupt marker must NOT create a new turn
      {
        type: 'user',
        timestamp: '2026-12-14T10:04:18.000Z',
        message: { role: 'user', content: '[Request interrupted by user]' },
      },
    ]);

    // 1. Verify transcript resolver resolves qodercli -> qoder-jsonl
    const resolved = resolveSessionTranscriptPath({
      cliId: 'qodercli',
      sessionId: 'bmx-qoder-1',
      cliSessionId: sid,
      cwd: workspaceDir,
    });
    expect(resolved).toEqual({ path: filePath, kind: 'qoder-jsonl' });

    // 2. Direct reader assertions
    const parsed = parseQoderInsight(filePath);
    expect(parsed.partial).toBe(false);
    expect(parsed.compactions).toBe(1);
    expect(parsed.spans).toHaveLength(10);

    // Turns: only 2 real prompts (meta, slash cmd, compact summary, sidechain, interrupt excluded)
    expect(parsed.turnPrompts).toHaveLength(2);
    expect(parsed.turnPrompts?.[0]).toMatchObject({
      text: 'Inspect src/app.ts and fix tests with api_key=<redacted>',
      truncated: false,
      source: { kind: 'user', senderType: 'user', senderName: 'Alice' },
    });
    expect(parsed.turnPrompts?.[1]).toMatchObject({
      text: 'Run pnpm test and check credentials file',
      truncated: false,
      source: { kind: 'a2a_agent', agentName: 'reviewer-bot', isBotSender: true, isA2A: true },
    });

    // Usage deduplication: streaming msg-t0-1 took final output_tokens=180 & model='claude-sonnet-4'
    expect(parsed.turnContext?.[0]).toEqual({
      turnIndex: 0,
      inputTokens: 1200,
      outputTokens: 180,
      cacheReadTokens: 300,
      cacheCreateTokens: 500,
      contextTokens: 2000,
      totalTokens: 2180,
      model: 'claude-sonnet-4',
    });
    expect(parsed.turnContext?.[1]).toEqual({
      turnIndex: 1,
      inputTokens: 2000,
      outputTokens: 100,
      cacheReadTokens: 1000,
      cacheCreateTokens: 0,
      contextTokens: 3000,
      totalTokens: 3100,
      model: 'claude-sonnet-4',
    });

    // Narration scrubbed & thinking/sidechain/api-error excluded
    expect(parsed.turnAgentSay?.[0]?.text).toBe('Checking app.ts now; noticed TOKEN=<redacted> in config.');
    expect(parsed.turnAgentSay?.[1]?.text).toBe('Running test suite now.');

    // Phase classification & durations
    const byTool = new Map(parsed.spans.map(s => [s.tool + ':' + s.turnIndex, s]));
    expect(byTool.get('Read:0')).toMatchObject({ phase: 'research', status: 'ok', durationMs: 2000 });
    expect(byTool.get('Grep:0')).toMatchObject({ phase: 'research', status: 'ok', durationMs: 2000 });
    expect(byTool.get('Edit:0')).toMatchObject({
      phase: 'edit',
      status: 'ok',
      durationMs: 2000,
      lineCounts: { added: 2, removed: 1 },
    });
    expect(byTool.get('TodoWrite:0')).toMatchObject({ phase: 'discuss', status: 'ok', durationMs: 2000 });
    expect(byTool.get('TaskCreate:0')).toMatchObject({ phase: 'discuss', status: 'ok', durationMs: 2000 });
    expect(byTool.get('Task:0')).toMatchObject({ phase: 'delegate', status: 'ok', durationMs: 2000 });
    expect(byTool.get('AskUserQuestion:0')).toMatchObject({ phase: 'discuss', status: 'ok', durationMs: 120_000 });
    expect(byTool.get('Bash:1')).toMatchObject({
      phase: 'run',
      status: 'error',
      durationMs: 75_000,
      outputSummary: 'exit 1',
      intent: { kind: 'test', subject: 'pnpm test' },
      result: { category: 'test_failed', exitCode: 1 },
      evidence: {
        command: { text: 'pnpm test --token <redacted>', truncated: false },
        output: { text: expect.stringContaining('OPENAI_API_KEY=<redacted>'), truncated: false },
      },
    });
    // User rejection is NOT counted as a tool error
    expect(byTool.get('Edit:1')).toMatchObject({ phase: 'edit', status: 'ok' });

    // 3. Full buildSafeInsightReport E2E (detail = 'spans')
    const report = buildSafeInsightReport(
      { cliId: 'qodercli', sessionId: 'bmx-qoder-1', cliSessionId: sid, cwd: workspaceDir },
      { detail: 'spans', now: NOW },
    );
    expect(report.status).toBe('ok');
    expect(report.cliId).toBe('qodercli');
    expect(report.agg.totalSpans).toBe(10);
    expect(report.agg.failedSpans).toBe(1);
    expect(report.agg.failByTool).toEqual({ Bash: 1 });
    // Only Bash (75s) is slow; AskUserQuestion (120s) is excluded as interactive wait
    expect(report.agg.slowSpans).toBe(1);
    expect(report.agg.compactions).toBe(1);
    expect(report.agg.phase.research.count).toBe(3); // Read:0, Grep:0, Read:1
    expect(report.agg.phase.edit.count).toBe(2); // Edit:0, Edit:1
    expect(report.agg.phase.run.count).toBe(1); // Bash:1
    expect(report.agg.phase.delegate.count).toBe(1); // Task:0
    expect(report.agg.phase.discuss.count).toBe(3); // TodoWrite:0, TaskCreate:0, AskUserQuestion:0
    // AskUserQuestion's 120s is excluded from discuss ms (only TodoWrite 2s + TaskCreate 2s = 4s)
    expect(report.agg.phase.discuss.ms).toBe(4000);
    // 3 reads / 2 edits = 1.5
    expect(report.agg.readWriteRatio).toBe(1.5);

    // Suggestions & diagnostics
    const suggestionIds = report.suggestions.map(s => s.id);
    expect(suggestionIds).toContain('tool_failure_present');
    expect(suggestionIds).toContain('slow_span');
    expect(suggestionIds).toContain('context_compaction');
    expect(report.diagnostics.map(d => d.kind)).toEqual(
      expect.arrayContaining(['tool_failure', 'slow_span', 'compaction']),
    );
    expect(report.recommendations.length).toBeGreaterThanOrEqual(3);

    // Work summary normalizes workspace paths to relative and outside absolute paths to basename
    expect(report.workSummary?.fileChanges.map(f => f.path)).toEqual(
      expect.arrayContaining(['src/app.ts', 'src/helper.ts', 'credentials.env']),
    );
    expect(report.workSummary?.commandsRun[0]?.command.text).toBe('pnpm test --token <redacted>');

    // Secret & private-path redaction invariant across the entire report
    const serializedReport = JSON.stringify(report);
    for (const secret of [
      'sk-supersecret123456',
      'sk-hiddenreason987654',
      'topsecretvalue99',
      'sk-cmdsecret999999',
      'sk-outputsecret777777',
      'ou_private_user_999',
      'ou_bot_hidden',
      'sidechain-secret-text',
      'private chain of thought',
      '/private/tenant/',
      'API Error: transient 503',
    ]) {
      expect(serializedReport).not.toContain(secret);
    }

    // 4. Full buildSafeInsightOverview E2E + dashboard cliCounts ordering
    const overview = await buildSafeInsightOverview(
      [
        {
          cliId: 'qodercli',
          sessionId: 'bmx-qoder-1',
          cliSessionId: sid,
          cwd: workspaceDir,
          title: 'Qoder debug session',
          lastMessageAt: Date.parse('2026-12-14T10:04:18.000Z'),
        },
      ],
      { now: NOW },
    );
    expect(overview.meta.analyzedSessions).toBe(1);
    expect(overview.meta.unsupportedSessions).toBe(0);
    expect(overview.agg.totalSpans).toBe(10);
    expect(overview.agg.failedSpans).toBe(1);
    expect(overview.topFailedTools).toEqual([{ tool: 'Bash', count: 1 }]);
    expect(overview.topSlowSessions).toHaveLength(1);
    expect(cliCounts(overview.sessions.map(toRecord))).toEqual([{ id: 'qodercli', count: 1 }]);

    // 5. Full buildSafeInsightConversation E2E with pagination & filters
    const convPage1 = buildSafeInsightConversation(
      { cliId: 'qodercli', sessionId: 'bmx-qoder-1', cliSessionId: sid, cwd: workspaceDir },
      { offset: 0, limit: 3 },
    );
    expect(convPage1.status).toBe('ok');
    expect(convPage1.messages).toHaveLength(3);
    expect(convPage1.hasMore).toBe(true);
    expect(convPage1.nextOffset).toBe(3);
    expect(convPage1.total).toBeGreaterThan(3);
    expect(convPage1.messages[0]).toMatchObject({ role: 'user', turnIndex: 0, author: 'Alice' });
    expect(convPage1.messages[1]).toMatchObject({ role: 'agent', turnIndex: 0, text: expect.stringContaining('Checking app.ts now') });

    const convPage2 = buildSafeInsightConversation(
      { cliId: 'qodercli', sessionId: 'bmx-qoder-1', cliSessionId: sid, cwd: workspaceDir },
      { offset: convPage1.nextOffset, limit: 3 },
    );
    expect(convPage2.status).toBe('ok');
    expect(convPage2.messages).toHaveLength(3);
    expect(convPage2.messages[0]!.id).not.toBe(convPage1.messages[0]!.id);

    const a2aOnly = buildSafeInsightConversation(
      { cliId: 'qodercli', sessionId: 'bmx-qoder-1', cliSessionId: sid, cwd: workspaceDir },
      { role: 'a2a_agent' },
    );
    expect(a2aOnly.total).toBe(1);
    expect(a2aOnly.messages[0]).toMatchObject({ role: 'a2a_agent', author: 'reviewer-bot', turnIndex: 1 });

    // Turn detail
    const turnDetail = buildSafeInsightTurnDetail(
      { cliId: 'qodercli', sessionId: 'bmx-qoder-1', cliSessionId: sid, cwd: workspaceDir },
      0,
    );
    expect(turnDetail.status).toBe('ok');
    expect(turnDetail.prompt?.text).toBe('Inspect src/app.ts and fix tests with api_key=<redacted>');
    expect(turnDetail.messages?.length).toBeGreaterThan(0);
  });

  it('triggers low_read_write_ratio diagnostic when edits outpace reads and supports str_replace / MultiEdit', () => {
    const sid = 'qoder-sess-rw-001';
    writeQoderTranscript(sid, [
      { type: 'user', timestamp: '2026-12-14T11:00:00.000Z', message: { role: 'user', content: 'Blindly edit two files' } },
      {
        type: 'assistant',
        timestamp: '2026-12-14T11:00:01.000Z',
        message: {
          id: 'm1',
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'e1',
              name: 'str_replace',
              input: { path: join(workspaceDir, 'a.ts'), old_string: 'x', new_string: 'y\nz' },
            },
            {
              type: 'tool_use',
              id: 'e2',
              name: 'MultiEdit',
              input: {
                file_path: join(workspaceDir, 'b.ts'),
                edits: [
                  { old_string: 'old1', new_string: 'new1\nnew2' },
                  { old_string: 'old2', new_string: 'new3' },
                ],
              },
            },
          ],
        },
      },
      {
        type: 'user',
        timestamp: '2026-12-14T11:00:02.000Z',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'e1', content: 'ok' },
            { type: 'tool_result', tool_use_id: 'e2', content: 'ok' },
          ],
        },
      },
    ]);

    const report = buildSafeInsightReport(
      { cliId: 'qodercli', sessionId: 'bmx-rw', cliSessionId: sid, cwd: workspaceDir },
      { detail: 'spans', now: NOW },
    );
    expect(report.status).toBe('ok');
    expect(report.agg.phase.edit.count).toBe(2);
    expect(report.agg.phase.research.count).toBe(0);
    expect(report.agg.readWriteRatio).toBe(0);
    expect(report.suggestions.map(s => s.id)).toContain('low_read_write_ratio');
    expect(report.diagnostics.map(d => d.kind)).toContain('read_write_imbalance');
    expect(report.workSummary?.fileChanges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: 'a.ts', edits: 1, added: 2, removed: 1 }),
        expect.objectContaining({ path: 'b.ts', edits: 1, added: 3, removed: 2 }),
      ]),
    );
  });

  it('canonicalizes Qoder native edit_file with old_str/new_str params (incl. nested edits)', () => {
    const sid = 'qoder-native-edit-001';
    writeQoderTranscript(sid, [
      { type: 'user', timestamp: '2026-12-14T11:30:00.000Z', message: { role: 'user', content: 'Edit via native tool' } },
      {
        type: 'assistant',
        timestamp: '2026-12-14T11:30:01.000Z',
        message: {
          id: 'm-native',
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'e-native',
              name: 'edit_file',
              input: { file_path: join(workspaceDir, 'c.ts'), old_str: 'one', new_str: 'two\nthree' },
            },
            {
              type: 'tool_use',
              id: 'e-native-multi',
              name: 'MultiEdit',
              input: {
                path: join(workspaceDir, 'd.ts'),
                edits: [{ old_str: 'a', new_str: 'b\nc' }],
              },
            },
          ],
        },
      },
      {
        type: 'user',
        timestamp: '2026-12-14T11:30:02.000Z',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'e-native', content: 'ok' },
            { type: 'tool_result', tool_use_id: 'e-native-multi', content: 'ok' },
          ],
        },
      },
    ]);

    const parsed = parseQoderInsight(join(qoderConfigDir, 'projects', qoderProjectSlug(workspaceDir), `${sid}.jsonl`));
    expect(parsed.spans).toHaveLength(2);
    const native = parsed.spans[0]!;
    const multi = parsed.spans[1]!;
    expect(native.tool).toBe('Edit');
    expect(native.phase).toBe('edit');
    expect(native.lineCounts).toEqual({ added: 2, removed: 1 });
    expect(multi.tool).toBe('MultiEdit');
    expect(multi.phase).toBe('edit');
    expect(multi.lineCounts).toEqual({ added: 2, removed: 1 });
  });

  it('does not count background task notifications as a turn boundary', () => {
    const sid = 'qoder-task-notif-001';
    writeQoderTranscript(sid, [
      { type: 'user', timestamp: '2026-12-14T11:40:00.000Z', message: { role: 'user', content: 'Real question one' } },
      {
        type: 'user',
        timestamp: '2026-12-14T11:40:01.000Z',
        message: { role: 'user', content: '<task-notification><task-id>t1</task-id><status>completed</status></task-notification>' },
      },
      { type: 'user', timestamp: '2026-12-14T11:40:02.000Z', message: { role: 'user', content: 'Real question two' } },
    ]);
    const parsed = parseQoderInsight(join(qoderConfigDir, 'projects', qoderProjectSlug(workspaceDir), `${sid}.jsonl`));
    expect(parsed.turnPrompts).toHaveLength(2);
    expect(parsed.turnPrompts?.[0]?.text).toBe('Real question one');
    expect(parsed.turnPrompts?.[1]?.text).toBe('Real question two');
  });

  it('pins a streaming assistant message to its starting turn when later chunks land after a queued user prompt', () => {
    // Pipelined / type-ahead: user B is persisted while assistant message A is
    // still streaming, so A's later chunks (tool call / final text / usage)
    // must stay attributed to turn 0 even though currentTurn has advanced to 1.
    const sid = 'qoder-interleaved-turn-001';
    writeQoderTranscript(sid, [
      { type: 'user', timestamp: '2026-12-14T12:00:00.000Z', message: { role: 'user', content: 'Prompt A' } },
      {
        type: 'assistant', timestamp: '2026-12-14T12:00:01.000Z',
        message: { id: 'msg-A', role: 'assistant', model: 'm', content: [{ type: 'text', text: 'A start' }], usage: { input_tokens: 100, output_tokens: 10 } },
      },
      { type: 'user', timestamp: '2026-12-14T12:00:02.000Z', message: { role: 'user', content: 'Prompt B (queued)' } },
      {
        type: 'assistant', timestamp: '2026-12-14T12:00:03.000Z',
        message: {
          id: 'msg-A', role: 'assistant', model: 'm',
          content: [{ type: 'tool_use', id: 'tu-A-read', name: 'Read', input: { file_path: join(workspaceDir, 'a.ts') } }],
          usage: { input_tokens: 120, output_tokens: 40 },
        },
      },
      {
        type: 'user', timestamp: '2026-12-14T12:00:04.000Z',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-A-read', content: 'file body' }] },
      },
      {
        type: 'assistant', timestamp: '2026-12-14T12:00:05.000Z',
        message: { id: 'msg-A', role: 'assistant', model: 'm', content: [{ type: 'text', text: 'A final' }], usage: { input_tokens: 140, output_tokens: 80 } },
      },
      {
        type: 'assistant', timestamp: '2026-12-14T12:00:06.000Z',
        message: { id: 'msg-B', role: 'assistant', model: 'm', content: [{ type: 'text', text: 'B answer' }], usage: { input_tokens: 200, output_tokens: 20 } },
      },
    ]);

    const parsed = parseQoderInsight(join(qoderConfigDir, 'projects', qoderProjectSlug(workspaceDir), `${sid}.jsonl`));

    const readSpan = parsed.spans.find(s => s.tool === 'Read');
    expect(readSpan?.turnIndex).toBe(0);
    expect(readSpan?.durationMs).toBe(1000);

    // A's final merged usage must backfill turn 0 (not stay at the first 100),
    // and B's usage must own turn 1.
    expect(parsed.turnContext?.[0]?.inputTokens).toBe(140);
    expect(parsed.turnContext?.[1]?.inputTokens).toBe(200);

    // Narration stays separated by owning turn.
    expect(parsed.turnAgentSay?.[0]?.text).toBe('A start\n\nA final');
    expect(parsed.turnAgentSay?.[1]?.text).toBe('B answer');

    // Activity watermarks follow the pinned turn.
    const t0 = Date.parse('2026-12-14T12:00:05.000Z');
    const t1 = Date.parse('2026-12-14T12:00:06.000Z');
    expect(parsed.turnActivityMs?.[0]).toBe(t0);
    expect(parsed.turnActivityMs?.[1]).toBe(t1);
  });

  it('resolves a late-discovered request alias to the message earliest turn even after a queued prompt', () => {
    // Alias discovery order mid-only -> (user B) -> rid-only -> mid+rid is
    // explicitly supported by qoder-usage. The rid-only fragment of message A
    // physically lands after user B but must still be attributed to turn 0.
    const sid = 'qoder-alias-late-001';
    writeQoderTranscript(sid, [
      { type: 'user', timestamp: '2026-12-14T13:00:00.000Z', message: { role: 'user', content: 'Prompt A' } },
      {
        type: 'assistant', timestamp: '2026-12-14T13:00:01.000Z',
        message: { id: 'msg-A', role: 'assistant', model: 'm', content: [{ type: 'text', text: 'A start' }], usage: { input_tokens: 100, output_tokens: 10 } },
      },
      { type: 'user', timestamp: '2026-12-14T13:00:02.000Z', message: { role: 'user', content: 'Prompt B' } },
      {
        type: 'assistant', timestamp: '2026-12-14T13:00:03.000Z',
        message: { role: 'assistant', model: 'm', content: [{ type: 'text', text: 'A middle' }], usage: { request_id: 'req-A', input_tokens: 120, output_tokens: 30 } },
      },
      {
        type: 'assistant', timestamp: '2026-12-14T13:00:04.000Z',
        message: { id: 'msg-A', role: 'assistant', model: 'm', content: [{ type: 'text', text: 'A final' }], usage: { request_id: 'req-A', input_tokens: 140, output_tokens: 80 } },
      },
      {
        type: 'assistant', timestamp: '2026-12-14T13:00:05.000Z',
        message: { id: 'msg-B', role: 'assistant', model: 'm', content: [{ type: 'text', text: 'B answer' }], usage: { input_tokens: 200, output_tokens: 20 } },
      },
    ]);

    const parsed = parseQoderInsight(join(qoderConfigDir, 'projects', qoderProjectSlug(workspaceDir), `${sid}.jsonl`));

    // No A content may leak into turn 1.
    expect(parsed.turnContext?.[1]?.inputTokens).toBe(200);
    expect(parsed.turnContext?.[0]?.inputTokens).toBe(140);
    expect(parsed.turnAgentSay?.[0]?.text).toBe('A start\n\nA middle\n\nA final');
    expect(parsed.turnAgentSay?.[1]?.text).toBe('B answer');
    expect(parsed.turnActivityMs?.[1]).toBe(Date.parse('2026-12-14T13:00:05.000Z'));
  });

  it('counts a trailing newline as line termination, not an extra empty line', () => {
    const sid = 'qoder-trailing-nl-001';
    writeQoderTranscript(sid, [
      { type: 'user', timestamp: '2026-12-14T13:30:00.000Z', message: { role: 'user', content: 'Replace one line' } },
      {
        type: 'assistant', timestamp: '2026-12-14T13:30:01.000Z',
        message: {
          id: 'm-nl', role: 'assistant',
          content: [{ type: 'tool_use', id: 'tu-nl', name: 'str_replace', input: { path: join(workspaceDir, 'f.ts'), old_str: 'x\n', new_str: 'y\n' } }],
        },
      },
      {
        type: 'user', timestamp: '2026-12-14T13:30:02.000Z',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-nl', content: 'ok' }] },
      },
    ]);
    const parsed = parseQoderInsight(join(qoderConfigDir, 'projects', qoderProjectSlug(workspaceDir), `${sid}.jsonl`));
    expect(parsed.spans[0]?.lineCounts).toEqual({ added: 1, removed: 1 });

    // Internal blank lines still count.
    const sid2 = 'qoder-blank-lines-001';
    writeQoderTranscript(sid2, [
      { type: 'user', timestamp: '2026-12-14T13:31:00.000Z', message: { role: 'user', content: 'Blank lines' } },
      {
        type: 'assistant', timestamp: '2026-12-14T13:31:01.000Z',
        message: {
          id: 'm-blank', role: 'assistant',
          content: [{ type: 'tool_use', id: 'tu-blank', name: 'Edit', input: { file_path: join(workspaceDir, 'g.ts'), old_string: 'a\n\nb', new_string: 'c\n\nd' } }],
        },
      },
      {
        type: 'user', timestamp: '2026-12-14T13:31:02.000Z',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-blank', content: 'ok' }] },
      },
    ]);
    const parsed2 = parseQoderInsight(join(qoderConfigDir, 'projects', qoderProjectSlug(workspaceDir), `${sid2}.jsonl`));
    expect(parsed2.spans[0]?.lineCounts).toEqual({ added: 3, removed: 3 });
  });

  it('handles truncated lines, malformed JSON, missing timestamps, unpaired tool calls, and empty files gracefully', () => {
    // 1. Empty file
    const emptySid = 'qoder-empty-001';
    const emptyPath = writeQoderTranscript(emptySid, [], { trailingNewline: false });
    const emptyParsed = parseQoderInsight(emptyPath);
    expect(emptyParsed.spans).toEqual([]);
    expect(emptyParsed.compactions).toBe(0);
    expect(emptyParsed.partial).toBe(false);
    expect(emptyParsed.firstEventMs).toBeUndefined();

    const emptyReport = buildSafeInsightReport(
      { cliId: 'qodercli', sessionId: 'bmx-empty', cliSessionId: emptySid, cwd: workspaceDir },
      { now: NOW },
    );
    expect(emptyReport.status).toBe('ok');
    expect(emptyReport.agg.totalSpans).toBe(0);

    // 2. Partial trailing line + corrupt JSON + missing timestamps + unpaired tool_use & orphan tool_result
    const messySid = 'qoder-messy-001';
    const messyPath = writeQoderTranscript(
      messySid,
      [
        '{not-valid-json',
        { type: 'user', message: { role: 'user', content: 'No timestamps here' } },
        {
          type: 'assistant',
          message: {
            id: 'm1',
            role: 'assistant',
            content: [
              { type: 'tool_use', id: 'tu-paired', name: 'Read', input: { file_path: join(workspaceDir, 'x.ts') } },
              { type: 'tool_use', id: 'tu-unpaired', name: 'Bash', input: { command: 'echo still running' } },
            ],
          },
        },
        {
          type: 'user',
          toolUseResult: { durationMs: 450 },
          message: {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'tu-paired', content: 'file body' },
              { type: 'tool_result', tool_use_id: 'tu-orphan', content: 'ignored' },
            ],
          },
        },
        '{"type":"assistant","message":{"id":"m-truncated","content":[{"type":"text","text":"half',
      ],
      { trailingNewline: false },
    );

    const messyParsed = parseQoderInsight(messyPath);
    expect(messyParsed.partial).toBe(true);
    expect(messyParsed.firstEventMs).toBeUndefined();
    expect(messyParsed.spans).toHaveLength(2);
    expect(messyParsed.spans[0]).toMatchObject({
      tool: 'Read',
      phase: 'research',
      status: 'ok',
      durationMs: 450,
    });
    expect(messyParsed.spans[1]).toMatchObject({
      tool: 'Bash',
      phase: 'run',
      status: 'running',
    });
    expect(messyParsed.spans[1]?.durationMs).toBeUndefined();

    const messyReport = buildSafeInsightReport(
      { cliId: 'qodercli', sessionId: 'bmx-messy', cliSessionId: messySid, cwd: workspaceDir },
      { detail: 'spans', now: NOW },
    );
    expect(messyReport.status).toBe('ok');
    expect(messyReport.meta.partial).toBe(true);
    expect(messyReport.spans?.[0]?.relStartMs).toBe(0);
    expect(messyReport.spans?.[1]?.status).toBe('running');
    expect(messyReport.spans?.[1]?.durationMs).toBeUndefined();
  });

  it('hits parse cache on unchanged file and invalidates immediately when file grows', () => {
    const sid = 'qoder-cache-001';
    const filePath = writeQoderTranscript(sid, [
      { type: 'user', timestamp: '2026-12-14T12:00:00.000Z', message: { role: 'user', content: 'Turn 1' } },
      {
        type: 'assistant',
        timestamp: '2026-12-14T12:00:01.000Z',
        message: {
          id: 'm1',
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'tu-1', name: 'Read', input: { file_path: join(workspaceDir, 'a.ts') } }],
        },
      },
      {
        type: 'user',
        timestamp: '2026-12-14T12:00:02.000Z',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'ok' }],
        },
      },
    ]);

    const query = { cliId: 'qodercli' as const, sessionId: 'bmx-cache', cliSessionId: sid, cwd: workspaceDir };
    const first = buildSafeInsightReport(query, { detail: 'spans', now: NOW });
    const second = buildSafeInsightReport(query, { detail: 'spans', now: NOW });
    expect(first.status).toBe('ok');
    expect(first.agg.totalSpans).toBe(1);
    expect(second.agg.totalSpans).toBe(1);
    expect(second.meta.asOf).toBe(first.meta.asOf);

    // Append a second tool span to the JSONL file — size grows -> cache must invalidate
    appendFileSync(
      filePath,
      [
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-12-14T12:00:03.000Z',
          message: {
            id: 'm2',
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'tu-2', name: 'Edit', input: { file_path: join(workspaceDir, 'a.ts'), old_string: 'a', new_string: 'b' } }],
          },
        }),
        JSON.stringify({
          type: 'user',
          timestamp: '2026-12-14T12:00:04.000Z',
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'tu-2', content: 'updated' }],
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const third = buildSafeInsightReport(query, { detail: 'spans', now: NOW });
    expect(third.status).toBe('ok');
    expect(third.agg.totalSpans).toBe(2);
    expect(third.agg.phase.research.count).toBe(1);
    expect(third.agg.phase.edit.count).toBe(1);
    expect(third.agg.readWriteRatio).toBe(1);
  });

  it('fails closed on oversized transcript exceeding maxTranscriptBytes', () => {
    const sid = 'qoder-oversized-001';
    const filePath = writeQoderTranscript(sid, [
      { type: 'user', timestamp: '2026-12-14T12:00:00.000Z', message: { role: 'user', content: 'x'.repeat(2048) } },
    ]);

    const parsed = parseQoderInsight(filePath, { maxTranscriptBytes: 256 });
    expect(parsed.partial).toBe(true);
    expect(parsed.spans).toEqual([]);
    expect(parsed.turnPrompts).toEqual([]);
  });
});

describe('Qoder CLI Insight OS-level security (symlink escape & real mkfifo)', () => {
  it.skipIf(!IS_POSIX)('fails closed on symlink leaf escape and symlinked ancestor under BOT_HOME with zero content leak', () => {
    const secretTarget = join(rootDir, 'host-secret.jsonl');
    writeFileSync(
      secretTarget,
      [
        JSON.stringify({ type: 'user', timestamp: '2026-12-14T10:00:00.000Z', message: { role: 'user', content: 'CANARY_HOST_SECRET_PROMPT' } }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-12-14T10:00:01.000Z',
          message: {
            id: 'm-secret',
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'tu-s', name: 'Bash', input: { command: 'echo CANARY_HOST_SECRET_CMD' } }],
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    // (a) Symlink leaf directly in Qoder project dir
    const leafSid = 'qoder-symlink-leaf-001';
    const slug = qoderProjectSlug(workspaceDir);
    const leafDir = join(botsRoot, APP_ID, 'qoder', 'projects', slug);
    mkdirSync(leafDir, { recursive: true });
    const symlinkLeaf = join(leafDir, `${leafSid}.jsonl`);
    symlinkSync(secretTarget, symlinkLeaf);

    expect(() => parseQoderInsight(symlinkLeaf)).toThrow();
    expect(() => parseQoderInsight(symlinkLeaf, { writableTreeRoot: botsRoot })).toThrow();

    const leafReport = buildSafeInsightReport(
      { cliId: 'qodercli', sessionId: 'bmx-leaf', cliSessionId: leafSid, cwd: workspaceDir, larkAppId: APP_ID },
      { detail: 'spans', now: NOW },
    );
    expect(leafReport.status).not.toBe('ok');
    expect(JSON.stringify(leafReport)).not.toContain('CANARY_HOST_SECRET');

    const leafConvPinned = buildSafeInsightConversation(
      { cliId: 'qodercli', sessionId: 'bmx-leaf', cliSessionId: leafSid, cwd: workspaceDir, larkAppId: APP_ID },
      { transcriptResolution: { path: symlinkLeaf, kind: 'qoder-jsonl', writableTreeRoot: botsRoot } },
    );
    expect(leafConvPinned.status).toBe('parse_error');
    expect(leafConvPinned.messages).toEqual([]);
    expect(JSON.stringify(leafConvPinned)).not.toContain('CANARY_HOST_SECRET');

    // (b) Symlinked ancestor directory inside BOT_HOME escaping to outside dir
    const outsideProjects = join(rootDir, 'outside-projects', slug);
    mkdirSync(outsideProjects, { recursive: true });
    const ancSid = 'qoder-symlink-anc-001';
    writeFileSync(
      join(outsideProjects, `${ancSid}.jsonl`),
      JSON.stringify({ type: 'user', timestamp: '2026-12-14T10:00:00.000Z', message: { role: 'user', content: 'CANARY_ANCESTOR_ESCAPE' } }) + '\n',
      'utf8',
    );
    const altAppId = 'cli_qoder_anc_escape';
    const altQoderDir = join(botsRoot, altAppId, 'qoder');
    mkdirSync(altQoderDir, { recursive: true });
    symlinkSync(join(rootDir, 'outside-projects'), join(altQoderDir, 'projects'));

    const escapedPath = join(altQoderDir, 'projects', slug, `${ancSid}.jsonl`);
    expect(() => parseQoderInsight(escapedPath, { writableTreeRoot: botsRoot })).toThrow();

    const ancReport = buildSafeInsightReport(
      { cliId: 'qodercli', sessionId: 'bmx-anc', cliSessionId: ancSid, cwd: workspaceDir, larkAppId: altAppId },
      { detail: 'spans', now: NOW },
    );
    expect(ancReport.status).not.toBe('ok');
    expect(JSON.stringify(ancReport)).not.toContain('CANARY_ANCESTOR_ESCAPE');

    // (c) Valid regular file under BOT_HOME succeeds cleanly with writableTreeRoot
    const validSid = 'qoder-bot-home-valid-001';
    writeBotHomeQoderTranscript(validSid, [
      { type: 'user', timestamp: '2026-12-14T10:00:00.000Z', message: { role: 'user', content: 'Bot home ok' } },
      {
        type: 'assistant',
        timestamp: '2026-12-14T10:00:01.000Z',
        message: {
          id: 'm-ok',
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'tu-ok', name: 'Read', input: { file_path: join(workspaceDir, 'ok.ts') } }],
        },
      },
      {
        type: 'user',
        timestamp: '2026-12-14T10:00:02.000Z',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-ok', content: 'ok' }] },
      },
    ]);
    const validResolved = resolveSessionTranscriptPath({
      cliId: 'qodercli',
      sessionId: 'bmx-valid-bot',
      cliSessionId: validSid,
      cwd: workspaceDir,
      larkAppId: APP_ID,
    });
    expect(validResolved?.kind).toBe('qoder-jsonl');
    expect(validResolved?.writableTreeRoot).toBe(botsRoot);

    const validReport = buildSafeInsightReport(
      { cliId: 'qodercli', sessionId: 'bmx-valid-bot', cliSessionId: validSid, cwd: workspaceDir, larkAppId: APP_ID },
      { detail: 'spans', now: NOW },
    );
    expect(validReport.status).toBe('ok');
    expect(validReport.agg.totalSpans).toBe(1);
  });

  it.skipIf(!IS_POSIX)('never hangs on a real OS mkfifo named pipe and fails closed immediately', () => {
    const fifoSid = 'qoder-fifo-001';
    const slug = qoderProjectSlug(workspaceDir);
    const fifoDir = join(botsRoot, APP_ID, 'qoder', 'projects', slug);
    mkdirSync(fifoDir, { recursive: true });
    const fifoPath = join(fifoDir, `${fifoSid}.jsonl`);
    execFileSync('mkfifo', [fifoPath]);

    const t0 = Date.now();
    expect(() => parseQoderInsight(fifoPath)).toThrow();
    expect(() => parseQoderInsight(fifoPath, { writableTreeRoot: botsRoot })).toThrow();

    const report = buildSafeInsightReport(
      { cliId: 'qodercli', sessionId: 'bmx-fifo', cliSessionId: fifoSid, cwd: workspaceDir, larkAppId: APP_ID },
      { detail: 'spans', now: NOW },
    );
    const convPinned = buildSafeInsightConversation(
      { cliId: 'qodercli', sessionId: 'bmx-fifo', cliSessionId: fifoSid, cwd: workspaceDir, larkAppId: APP_ID },
      { transcriptResolution: { path: fifoPath, kind: 'qoder-jsonl', writableTreeRoot: botsRoot } },
    );
    const elapsedMs = Date.now() - t0;

    expect(elapsedMs).toBeLessThan(FIFO_BUDGET_MS);
    expect(report.status).not.toBe('ok');
    expect(convPinned.status).toBe('parse_error');
    expect(convPinned.messages).toEqual([]);
  });
});
