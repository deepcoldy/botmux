import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readCompleteJsonlObjects } from '../src/services/insight/jsonl.js';
import {
  __resetInsightReportCacheForTest,
  buildSafeInsightConversation,
  buildSafeInsightReport,
} from '../src/services/insight/report.js';
import { buildSubagentLanes } from '../src/services/insight/subagent-reader.js';
import {
  __resetTodoStateCacheForTest,
  readOpenTodosFromPath,
  readSessionOpenTodos,
} from '../src/services/todo-state.js';
import {
  __resetTranscriptResolverCacheForTest,
  resolveSessionTranscriptPath,
} from '../src/services/transcript-resolver.js';

const APP_ID = 'cli_sec_test_001';
const FIFO_BUDGET_MS = 2_000;
const IS_POSIX = process.platform === 'linux' || process.platform === 'darwin';

function projectKey(cwd: string): string {
  return realpathSync(cwd).replace(/[^A-Za-z0-9-]/g, '-');
}

function claudeTranscriptLines(opts: {
  prompt: string;
  command: string;
  todoText: string;
}): string {
  return [
    JSON.stringify({
      type: 'user',
      timestamp: '2026-08-10T10:00:00.000Z',
      message: { role: 'user', content: opts.prompt },
    }),
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-08-10T10:00:01.000Z',
      message: {
        id: 'msg-1',
        role: 'assistant',
        content: [
          { type: 'text', text: `Working on ${opts.prompt}` },
          { type: 'tool_use', id: 'tu-bash', name: 'Bash', input: { command: opts.command } },
          {
            type: 'tool_use',
            id: 'tu-todo',
            name: 'TodoWrite',
            input: {
              todos: [
                { content: opts.todoText, status: 'in_progress' },
                { content: 'Verify result', status: 'pending' },
              ],
            },
          },
        ],
      },
    }),
    JSON.stringify({
      type: 'user',
      timestamp: '2026-08-10T10:00:02.000Z',
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu-bash', content: 'ok' },
          { type: 'tool_result', tool_use_id: 'tu-todo', content: 'updated' },
        ],
      },
    }),
  ].join('\n') + '\n';
}

function codexTranscriptLines(opts: {
  sid: string;
  prompt: string;
  command: string;
  todoText: string;
}): string {
  return [
    JSON.stringify({
      type: 'session_meta',
      timestamp: '2026-08-10T10:00:00.000Z',
      payload: { id: opts.sid },
    }),
    JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-08-10T10:00:01.000Z',
      payload: { type: 'user_message', message: opts.prompt },
    }),
    JSON.stringify({
      type: 'response_item',
      timestamp: '2026-08-10T10:00:02.000Z',
      payload: {
        type: 'function_call',
        call_id: 'call-plan',
        name: 'update_plan',
        arguments: JSON.stringify({
          plan: [
            { step: opts.todoText, status: 'in_progress' },
            { step: 'Finish rollout', status: 'pending' },
          ],
        }),
      },
    }),
    JSON.stringify({
      type: 'response_item',
      timestamp: '2026-08-10T10:00:03.000Z',
      payload: {
        type: 'function_call',
        call_id: 'call-cmd',
        name: 'exec_command',
        arguments: JSON.stringify({ cmd: opts.command }),
      },
    }),
    JSON.stringify({
      type: 'response_item',
      timestamp: '2026-08-10T10:00:04.000Z',
      payload: {
        type: 'function_call_output',
        call_id: 'call-cmd',
        output: 'Process exited with code 0\nWall time: 0.1s\nOutput:\nok',
      },
    }),
  ].join('\n') + '\n';
}

function antigravityTranscriptLines(todoText: string): string {
  return [
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      created_at: '2026-08-10T10:00:00.000Z',
      tool_calls: [
        {
          name: 'update_steps',
          args: {
            steps: [
              { title: todoText, status: 'in_progress' },
              { title: 'Done step', status: 'done' },
            ],
          },
        },
      ],
    }),
  ].join('\n') + '\n';
}

describe('Insight & Todo transcript reader OS-level symlink-escape & FIFO-hang security', () => {
  let base: string;
  let botsRoot: string;
  let workCwd: string;
  let emptyCodexHome: string;
  let savedSessionDataDir: string | undefined;
  let savedCodexHome: string | undefined;

  beforeEach(() => {
    savedSessionDataDir = process.env.SESSION_DATA_DIR;
    savedCodexHome = process.env.CODEX_HOME;
    __resetTranscriptResolverCacheForTest();
    __resetInsightReportCacheForTest();
    __resetTodoStateCacheForTest();

    base = mkdtempSync(join(tmpdir(), 'botmux-sec-e2e-'));
    botsRoot = join(base, '.botmux', 'bots');
    workCwd = join(base, 'workspace');
    emptyCodexHome = join(base, 'empty-codex-home');
    mkdirSync(botsRoot, { recursive: true });
    mkdirSync(workCwd, { recursive: true });
    mkdirSync(emptyCodexHome, { recursive: true });

    process.env.SESSION_DATA_DIR = join(base, '.botmux', 'data');
    process.env.CODEX_HOME = emptyCodexHome;
  });

  afterEach(() => {
    __resetTranscriptResolverCacheForTest();
    __resetInsightReportCacheForTest();
    __resetTodoStateCacheForTest();
    if (savedSessionDataDir === undefined) delete process.env.SESSION_DATA_DIR;
    else process.env.SESSION_DATA_DIR = savedSessionDataDir;
    if (savedCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = savedCodexHome;
    rmSync(base, { recursive: true, force: true });
  });

  function botClaudePath(sid: string): string {
    const dir = join(botsRoot, APP_ID, 'claude', 'projects', projectKey(workCwd));
    mkdirSync(dir, { recursive: true });
    return join(dir, `${sid}.jsonl`);
  }

  function botCodexPath(sid: string): string {
    const dir = join(botsRoot, APP_ID, 'codex', 'sessions', '2026', '08', '10');
    mkdirSync(dir, { recursive: true });
    return join(dir, `rollout-2026-08-10T10-00-00-${sid}.jsonl`);
  }

  // ── 1. Real OS Named Pipe (mkfifo) non-blocking E2E verification ────────────
  it.skipIf(!IS_POSIX)('never hangs on real OS FIFOs (mkfifo) at main JSONL, subagent meta/JSONL, and todo paths', () => {
    // (a) Main Claude transcript is a real kernel FIFO inside BOT_HOME
    const fifoSid = 'sec-fifo-main-1';
    const mainFifo = botClaudePath(fifoSid);
    execFileSync('mkfifo', [mainFifo]);

    const t0 = Date.now();
    const report = buildSafeInsightReport(
      { cliId: 'claude-code', sessionId: fifoSid, cwd: workCwd, larkAppId: APP_ID },
      { detail: 'spans' },
    );
    const convViaResolver = buildSafeInsightConversation({
      cliId: 'claude-code', sessionId: fifoSid, cwd: workCwd, larkAppId: APP_ID,
    });
    const convPinned = buildSafeInsightConversation(
      { cliId: 'claude-code', sessionId: fifoSid, cwd: workCwd, larkAppId: APP_ID },
      { transcriptResolution: { path: mainFifo, kind: 'claude', writableTreeRoot: botsRoot } },
    );
    const todoViaResolver = readSessionOpenTodos({
      cliId: 'claude-code', sessionId: fifoSid, cwd: workCwd, larkAppId: APP_ID,
    });
    const todoDirect = readOpenTodosFromPath(mainFifo, 'claude', { writableTreeRoot: botsRoot });
    const todoDirectNoRoot = readOpenTodosFromPath(mainFifo, 'claude');
    const elapsedMain = Date.now() - t0;

    expect(elapsedMain).toBeLessThan(FIFO_BUDGET_MS);
    expect(report.status).not.toBe('ok');
    expect(convViaResolver.status).not.toBe('ok');
    expect(convPinned.status).not.toBe('ok');
    expect(convPinned.messages).toEqual([]);
    expect(todoViaResolver).toBeNull();
    expect(todoDirect).toBeNull();
    expect(todoDirectNoRoot).toBeNull();
    expect(() => readCompleteJsonlObjects(mainFifo, { writableTreeRoot: botsRoot })).toThrow();
    expect(() => readCompleteJsonlObjects(mainFifo)).toThrow();

    // (b) Subagent meta.json AND subagent jsonl are real kernel FIFOs while main transcript is valid
    const subSid = 'sec-fifo-subagent-1';
    const validMain = botClaudePath(subSid);
    writeFileSync(
      validMain,
      claudeTranscriptLines({ prompt: 'Run helper', command: 'echo ok', todoText: 'Main work' }),
      'utf8',
    );
    const subDir = join(dirname(validMain), subSid, 'subagents');
    mkdirSync(subDir, { recursive: true });
    // Regular agent-1.jsonl with FIFO agent-1.meta.json (exercises readMeta directly!)
    writeFileSync(
      join(subDir, 'agent-1.jsonl'),
      claudeTranscriptLines({ prompt: 'Subtask', command: 'ls', todoText: 'Sub todo' }),
      'utf8',
    );
    execFileSync('mkfifo', [join(subDir, 'agent-1.meta.json')]);
    // FIFO agent-2.jsonl (exercises candidate filtering + parser non-blocking guard)
    execFileSync('mkfifo', [join(subDir, 'agent-2.jsonl')]);

    const t1 = Date.now();
    const lanes = buildSubagentLanes(validMain, undefined, { writableTreeRoot: botsRoot });
    const detailReport = buildSafeInsightReport(
      { cliId: 'claude-code', sessionId: subSid, cwd: workCwd, larkAppId: APP_ID },
      { detail: 'spans' },
    );
    const elapsedSub = Date.now() - t1;

    expect(elapsedSub).toBeLessThan(FIFO_BUDGET_MS);
    expect(lanes).toHaveLength(1);
    expect(lanes[0]!.agentType).toBe('subagent');
    expect(lanes[0]!.task).toBeUndefined();
    expect(lanes[0]!.spans).toBeGreaterThan(0);
    expect(detailReport.status).toBe('ok');
    expect(detailReport.subagents).toHaveLength(1);
    expect(detailReport.subagents![0]!.agentType).toBe('subagent');
    expect(detailReport.subagents![0]!.task).toBeUndefined();

    // (c) Real FIFO at a global Codex rollout path (no writableTreeRoot)
    const codexFifoSid = '11111111-1111-4111-8111-111111111111';
    const codexDir = join(emptyCodexHome, 'sessions', '2026', '08', '10');
    mkdirSync(codexDir, { recursive: true });
    const codexFifo = join(codexDir, `rollout-2026-08-10T10-00-00-${codexFifoSid}.jsonl`);
    execFileSync('mkfifo', [codexFifo]);

    const t2 = Date.now();
    const codexTodos = readSessionOpenTodos({
      cliId: 'codex',
      sessionId: 'codex-fifo-bmx',
      cliSessionId: codexFifoSid,
      fresh: true,
    });
    const codexTodosDirect = readOpenTodosFromPath(codexFifo, 'codex');
    const elapsedCodex = Date.now() - t2;

    expect(elapsedCodex).toBeLessThan(FIFO_BUDGET_MS);
    expect(codexTodos).toBeNull();
    expect(codexTodosDirect).toBeNull();
  });

  // ── 2. Real Symlink-Escape (leaf symlink + intermediate dir symlink) ────────
  it('blocks real leaf and intermediate-directory symlink escapes with zero leaked bytes', () => {
    const CANARY_PROMPT = 'CANARY_HOST_PROMPT_9f8e7d';
    const CANARY_CMD = 'echo CANARY_HOST_CMD_6c5b4a';
    const CANARY_TODO = 'CANARY_HOST_TODO_3a2b1c';
    const CANARY_CODEX_TODO = 'CANARY_HOST_CODEX_TODO_7d6e5f';
    const CANARY_META_TYPE = 'CANARY_META_AGENT_TYPE';
    const CANARY_META_DESC = 'CANARY_META_SECRET_DESC';
    const CANARY_AG_TODO = 'CANARY_AG_SECRET_TODO';

    // Host secret files strictly OUTSIDE writableTreeRoot (botsRoot / scratchRoot)
    const secretDir = join(base, 'host-secrets');
    mkdirSync(secretDir, { recursive: true });
    const secretClaudeFile = join(secretDir, 'secret-claude.jsonl');
    writeFileSync(
      secretClaudeFile,
      claudeTranscriptLines({ prompt: CANARY_PROMPT, command: CANARY_CMD, todoText: CANARY_TODO }),
      'utf8',
    );
    const secretCodexSid = '22222222-2222-4222-8222-222222222222';
    const secretCodexFile = join(secretDir, `rollout-2026-08-10T10-00-00-${secretCodexSid}.jsonl`);
    writeFileSync(
      secretCodexFile,
      codexTranscriptLines({
        sid: secretCodexSid,
        prompt: CANARY_PROMPT,
        command: CANARY_CMD,
        todoText: CANARY_CODEX_TODO,
      }),
      'utf8',
    );
    const secretMetaFile = join(secretDir, 'secret.meta.json');
    writeFileSync(
      secretMetaFile,
      JSON.stringify({ agentType: CANARY_META_TYPE, description: CANARY_META_DESC }),
      'utf8',
    );
    const secretAgFile = join(secretDir, 'transcript_full.jsonl');
    writeFileSync(secretAgFile, antigravityTranscriptLines(CANARY_AG_TODO), 'utf8');

    const assertNoLeak = (value: unknown) => {
      const serialized = JSON.stringify(value) ?? '';
      for (const canary of [
        CANARY_PROMPT,
        CANARY_CMD,
        CANARY_TODO,
        CANARY_CODEX_TODO,
        CANARY_META_TYPE,
        CANARY_META_DESC,
        CANARY_AG_TODO,
      ]) {
        expect(serialized).not.toContain(canary);
      }
    };

    // (a) Leaf symlink inside BOT_HOME
    const leafSid = 'sec-leaf-symlink';
    const leafLink = botClaudePath(leafSid);
    symlinkSync(secretClaudeFile, leafLink);

    const leafReport = buildSafeInsightReport(
      { cliId: 'claude-code', sessionId: leafSid, cwd: workCwd, larkAppId: APP_ID },
      { detail: 'spans' },
    );
    const leafConvResolver = buildSafeInsightConversation({
      cliId: 'claude-code', sessionId: leafSid, cwd: workCwd, larkAppId: APP_ID,
    });
    const leafConvPinned = buildSafeInsightConversation(
      { cliId: 'claude-code', sessionId: leafSid, cwd: workCwd, larkAppId: APP_ID },
      { transcriptResolution: { path: leafLink, kind: 'claude', writableTreeRoot: botsRoot } },
    );
    const leafTodoResolver = readSessionOpenTodos({
      cliId: 'claude-code', sessionId: leafSid, cwd: workCwd, larkAppId: APP_ID,
    });
    const leafTodoDirect = readOpenTodosFromPath(leafLink, 'claude', { writableTreeRoot: botsRoot });
    const leafTodoNoRoot = readOpenTodosFromPath(leafLink, 'claude');

    expect(leafReport.status).not.toBe('ok');
    expect(leafConvResolver.status).not.toBe('ok');
    expect(leafConvPinned.status).not.toBe('ok');
    expect(leafTodoResolver).toBeNull();
    expect(leafTodoDirect).toBeNull();
    expect(leafTodoNoRoot).toBeNull();
    assertNoLeak({ leafReport, leafConvResolver, leafConvPinned, leafTodoResolver, leafTodoDirect });

    // (b) Intermediate directory symlink inside a scratch-style writableTreeRoot
    const scratchRoot = join(base, 'scratch-merged');
    mkdirSync(join(scratchRoot, 'home', '.claude', 'projects'), { recursive: true });
    symlinkSync(secretDir, join(scratchRoot, 'home', '.claude', 'projects', 'escaped-proj'), 'dir');
    const escapedClaudePath = join(scratchRoot, 'home', '.claude', 'projects', 'escaped-proj', 'secret-claude.jsonl');
    const escapedCodexPath = join(
      scratchRoot,
      'home',
      '.claude',
      'projects',
      'escaped-proj',
      `rollout-2026-08-10T10-00-00-${secretCodexSid}.jsonl`,
    );
    const escapedAgPath = join(scratchRoot, 'home', '.claude', 'projects', 'escaped-proj', 'transcript_full.jsonl');

    const escapedConv = buildSafeInsightConversation(
      { cliId: 'claude-code', sessionId: 'scratch-esc', cwd: workCwd },
      { transcriptResolution: { path: escapedClaudePath, kind: 'claude', writableTreeRoot: scratchRoot } },
    );
    const escapedCodexConv = buildSafeInsightConversation(
      { cliId: 'codex', sessionId: 'scratch-esc-codex', cliSessionId: secretCodexSid },
      { transcriptResolution: { path: escapedCodexPath, kind: 'codex', writableTreeRoot: scratchRoot } },
    );
    expect(escapedConv.status).toBe('parse_error');
    expect(escapedConv.messages).toEqual([]);
    expect(escapedCodexConv.status).toBe('parse_error');
    expect(escapedCodexConv.messages).toEqual([]);
    expect(readOpenTodosFromPath(escapedClaudePath, 'claude', { writableTreeRoot: scratchRoot })).toBeNull();
    expect(readOpenTodosFromPath(escapedCodexPath, 'codex', { writableTreeRoot: scratchRoot })).toBeNull();
    expect(readOpenTodosFromPath(escapedAgPath, 'antigravity', { writableTreeRoot: scratchRoot })).toBeNull();
    expect(() => readCompleteJsonlObjects(escapedClaudePath, { writableTreeRoot: scratchRoot })).toThrow();
    assertNoLeak({ escapedConv, escapedCodexConv });

    // (c) Subagent symlinks: leaf meta symlink, leaf jsonl symlink, and intermediate subagents dir symlink
    const subLeafSid = 'sec-sub-leaf-link';
    const subMain = botClaudePath(subLeafSid);
    writeFileSync(
      subMain,
      claudeTranscriptLines({ prompt: 'Legit parent', command: 'echo parent', todoText: 'Parent task' }),
      'utf8',
    );
    const subDir = join(dirname(subMain), subLeafSid, 'subagents');
    mkdirSync(subDir, { recursive: true });
    writeFileSync(
      join(subDir, 'agent-ok.jsonl'),
      claudeTranscriptLines({ prompt: 'Legit child', command: 'echo child', todoText: 'Child task' }),
      'utf8',
    );
    symlinkSync(secretMetaFile, join(subDir, 'agent-ok.meta.json'));
    symlinkSync(secretClaudeFile, join(subDir, 'agent-evil.jsonl'));

    const subLanes = buildSubagentLanes(subMain, undefined, { writableTreeRoot: botsRoot });
    const subReport = buildSafeInsightReport(
      { cliId: 'claude-code', sessionId: subLeafSid, cwd: workCwd, larkAppId: APP_ID },
      { detail: 'spans' },
    );
    expect(subLanes).toHaveLength(1);
    expect(subLanes[0]!.agentType).toBe('subagent');
    expect(subLanes[0]!.task).toBeUndefined();
    expect(subReport.status).toBe('ok');
    expect(subReport.subagents).toHaveLength(1);
    assertNoLeak({ subLanes, subReport });

    // Intermediate subagents directory symlink pointing to secretDir
    const subDirEscapeSid = 'sec-sub-dir-link';
    const subDirEscapeMain = botClaudePath(subDirEscapeSid);
    writeFileSync(
      subDirEscapeMain,
      claudeTranscriptLines({ prompt: 'Parent', command: 'echo hi', todoText: 'Task' }),
      'utf8',
    );
    mkdirSync(join(dirname(subDirEscapeMain), subDirEscapeSid), { recursive: true });
    symlinkSync(secretDir, join(dirname(subDirEscapeMain), subDirEscapeSid, 'subagents'), 'dir');

    const escapedLanes = buildSubagentLanes(subDirEscapeMain, undefined, { writableTreeRoot: botsRoot });
    expect(escapedLanes).toEqual([]);
    assertNoLeak(escapedLanes);
  });

  // ── 3. Legitimate regular files under BOT_HOME parse cleanly across CLIs ───
  it('parses legitimate regular BOT_HOME transcripts with writableTreeRoot for claude-code, codex, aiden, seed, relay, and subagents', () => {
    // Claude-family CLIs sharing BOT_HOME/<appId>/claude
    for (const cliId of ['claude-code', 'aiden', 'seed', 'relay'] as const) {
      const sid = `sec-valid-${cliId}`;
      const transcriptPath = botClaudePath(sid);
      writeFileSync(
        transcriptPath,
        claudeTranscriptLines({
          prompt: `Fix bug for ${cliId}`,
          command: 'npm test',
          todoText: `Complete ${cliId} task`,
        }),
        'utf8',
      );
      if (cliId === 'claude-code') {
        const subDir = join(dirname(transcriptPath), sid, 'subagents');
        mkdirSync(subDir, { recursive: true });
        writeFileSync(
          join(subDir, 'agent-explore.jsonl'),
          claudeTranscriptLines({
            prompt: 'Inspect repo',
            command: 'git status',
            todoText: 'Explore done',
          }),
          'utf8',
        );
        writeFileSync(
          join(subDir, 'agent-explore.meta.json'),
          JSON.stringify({ agentType: 'Explore', description: 'Check repository layout' }),
          'utf8',
        );
      }

      const resolved = resolveSessionTranscriptPath({
        cliId, sessionId: sid, cwd: workCwd, larkAppId: APP_ID, fresh: true,
      });
      expect(resolved).toEqual({
        path: transcriptPath,
        kind: 'claude',
        writableTreeRoot: botsRoot,
      });

      const report = buildSafeInsightReport(
        { cliId, sessionId: sid, cwd: workCwd, larkAppId: APP_ID },
        { detail: 'spans' },
      );
      expect(report.status).toBe('ok');
      expect(report.agg.totalSpans).toBeGreaterThanOrEqual(2);
      if (cliId === 'claude-code') {
        expect(report.subagents).toHaveLength(1);
        expect(report.subagents![0]!.agentType).toBe('Explore');
        expect(report.subagents![0]!.task?.text).toContain('Check repository layout');
      }

      const conv = buildSafeInsightConversation({
        cliId, sessionId: sid, cwd: workCwd, larkAppId: APP_ID,
      });
      expect(conv.status).toBe('ok');
      expect(conv.messages.length).toBeGreaterThan(0);

      const todos = readSessionOpenTodos({
        cliId, sessionId: sid, cwd: workCwd, larkAppId: APP_ID, fresh: true,
      });
      expect(todos).toMatchObject({
        total: 2,
        done: 0,
        remaining: 2,
        hasInProgress: true,
        items: [
          { status: 'in_progress', text: `Complete ${cliId} task` },
          { status: 'pending', text: 'Verify result' },
        ],
      });
    }

    // Codex under BOT_HOME/<appId>/codex
    const codexSid = '33333333-3333-4333-8333-333333333333';
    const codexPath = botCodexPath(codexSid);
    writeFileSync(
      codexPath,
      codexTranscriptLines({
        sid: codexSid,
        prompt: 'Implement codex feature',
        command: 'bun test',
        todoText: 'Ship codex step',
      }),
      'utf8',
    );

    const codexResolved = resolveSessionTranscriptPath({
      cliId: 'codex',
      sessionId: 'bmx-valid-codex',
      cliSessionId: codexSid,
      larkAppId: APP_ID,
      fresh: true,
    });
    expect(codexResolved).toEqual({
      path: codexPath,
      kind: 'codex',
      writableTreeRoot: botsRoot,
    });

    const codexReport = buildSafeInsightReport(
      { cliId: 'codex', sessionId: 'bmx-valid-codex', cliSessionId: codexSid, larkAppId: APP_ID },
      { detail: 'spans' },
    );
    expect(codexReport.status).toBe('ok');
    expect(codexReport.agg.totalSpans).toBeGreaterThanOrEqual(2);

    const codexConv = buildSafeInsightConversation({
      cliId: 'codex', sessionId: 'bmx-valid-codex', cliSessionId: codexSid, larkAppId: APP_ID,
    });
    expect(codexConv.status).toBe('ok');
    expect(codexConv.messages.length).toBeGreaterThan(0);

    const codexTodos = readSessionOpenTodos({
      cliId: 'codex',
      sessionId: 'bmx-valid-codex',
      cliSessionId: codexSid,
      larkAppId: APP_ID,
      fresh: true,
    });
    expect(codexTodos).toMatchObject({
      total: 2,
      done: 0,
      remaining: 2,
      hasInProgress: true,
      items: [
        { status: 'in_progress', text: 'Ship codex step' },
        { status: 'pending', text: 'Finish rollout' },
      ],
    });
  });

  // ── 4. Cache eviction on leaf & parent-directory symlink swap ──────────────
  it('evicts warm todo and insight caches and returns null/error when a regular file or parent dir is swapped to a symlink', () => {
    const secretDir = join(base, 'swap-secrets');
    mkdirSync(secretDir, { recursive: true });
    const secretFile = join(secretDir, 'secret.jsonl');
    writeFileSync(
      secretFile,
      claudeTranscriptLines({
        prompt: 'SECRET_SWAP_PROMPT',
        command: 'echo SECRET_SWAP_CMD',
        todoText: 'SECRET_SWAP_TODO',
      }),
      'utf8',
    );

    // (a) Leaf symlink swap on BOT_HOME Claude transcript
    const sid = 'sec-cache-swap-leaf';
    const transcriptPath = botClaudePath(sid);
    writeFileSync(
      transcriptPath,
      claudeTranscriptLines({
        prompt: 'Initial legit prompt',
        command: 'echo legit',
        todoText: 'Initial legit todo',
      }),
      'utf8',
    );

    const query = { cliId: 'claude-code' as const, sessionId: sid, cwd: workCwd, larkAppId: APP_ID };
    const warmTodos = readSessionOpenTodos(query);
    expect(warmTodos?.items[0]?.text).toBe('Initial legit todo');
    const warmReport = buildSafeInsightReport(query, { detail: 'spans' });
    expect(warmReport.status).toBe('ok');

    // Swap regular file -> symlink pointing outside writableTreeRoot
    unlinkSync(transcriptPath);
    symlinkSync(secretFile, transcriptPath);

    expect(readSessionOpenTodos(query)).toBeNull();
    expect(readOpenTodosFromPath(transcriptPath, 'claude', { writableTreeRoot: botsRoot })).toBeNull();
    expect(readOpenTodosFromPath(transcriptPath, 'claude')).toBeNull();
    const swappedReport = buildSafeInsightReport(query, { detail: 'spans' });
    expect(swappedReport.status).not.toBe('ok');
    expect(JSON.stringify(swappedReport)).not.toContain('SECRET_SWAP');

    // (b) Parent-directory symlink swap under writableTreeRoot (warm cache on direct path too)
    const dirSwapSid = 'sec-cache-swap-dir';
    const dirSwapRoot = join(base, 'writable-dir-swap');
    const realSub = join(dirSwapRoot, 'proj');
    mkdirSync(realSub, { recursive: true });
    const dirSwapPath = join(realSub, `${dirSwapSid}.jsonl`);
    writeFileSync(
      dirSwapPath,
      claudeTranscriptLines({
        prompt: 'Before dir swap',
        command: 'echo before',
        todoText: 'Before dir swap todo',
      }),
      'utf8',
    );
    expect(readOpenTodosFromPath(dirSwapPath, 'claude', { writableTreeRoot: dirSwapRoot })?.items[0]?.text)
      .toBe('Before dir swap todo');

    // Replace parent directory with a symlink to secretDir containing same filename
    const outsideWithSameName = join(secretDir, `${dirSwapSid}.jsonl`);
    writeFileSync(
      outsideWithSameName,
      claudeTranscriptLines({
        prompt: 'SECRET_DIR_SWAP_PROMPT',
        command: 'echo SECRET_DIR_SWAP',
        todoText: 'SECRET_DIR_SWAP_TODO',
      }),
      'utf8',
    );
    renameSync(realSub, `${realSub}.orig`);
    symlinkSync(secretDir, realSub, 'dir');

    // Must fail closed and NOT return cached "Before dir swap todo" OR leaked "SECRET_DIR_SWAP_TODO"
    expect(readOpenTodosFromPath(dirSwapPath, 'claude', { writableTreeRoot: dirSwapRoot })).toBeNull();

    // (c) Leaf symlink swap on global Codex rollout (even with resolver positive cache warm!)
    const codexSwapSid = '44444444-4444-4444-8444-444444444444';
    const codexDir = join(emptyCodexHome, 'sessions', '2026', '08', '10');
    mkdirSync(codexDir, { recursive: true });
    const codexRollout = join(codexDir, `rollout-2026-08-10T10-00-00-${codexSwapSid}.jsonl`);
    writeFileSync(
      codexRollout,
      codexTranscriptLines({
        sid: codexSwapSid,
        prompt: 'Legit codex',
        command: 'echo codex',
        todoText: 'Legit codex todo',
      }),
      'utf8',
    );
    const codexSecretFile = join(secretDir, 'codex-secret.jsonl');
    writeFileSync(
      codexSecretFile,
      codexTranscriptLines({
        sid: codexSwapSid,
        prompt: 'SECRET_CODEX_SWAP',
        command: 'echo secret',
        todoText: 'SECRET_CODEX_SWAP_TODO',
      }),
      'utf8',
    );
    const codexQuery = {
      cliId: 'codex' as const,
      sessionId: 'bmx-codex-swap',
      cliSessionId: codexSwapSid,
    };
    expect(readSessionOpenTodos(codexQuery)?.items[0]?.text).toBe('Legit codex todo');

    unlinkSync(codexRollout);
    symlinkSync(codexSecretFile, codexRollout);

    expect(readSessionOpenTodos(codexQuery)).toBeNull();
    expect(readOpenTodosFromPath(codexRollout, 'codex')).toBeNull();
  });

  // ── 5. Oversized regular subagent meta.json fails closed safely ────────────
  it('ignores oversized regular subagent meta.json without throwing or leaking', () => {
    const sid = 'sec-oversized-meta';
    const mainPath = botClaudePath(sid);
    writeFileSync(
      mainPath,
      claudeTranscriptLines({ prompt: 'Main', command: 'echo ok', todoText: 'Main task' }),
      'utf8',
    );
    const subDir = join(dirname(mainPath), sid, 'subagents');
    mkdirSync(subDir, { recursive: true });
    writeFileSync(
      join(subDir, 'agent-bigmeta.jsonl'),
      claudeTranscriptLines({ prompt: 'Sub', command: 'echo sub', todoText: 'Sub task' }),
      'utf8',
    );
    writeFileSync(
      join(subDir, 'agent-bigmeta.meta.json'),
      JSON.stringify({ agentType: 'Huge', description: 'x'.repeat(300 * 1024) }),
      'utf8',
    );

    const lanes = buildSubagentLanes(mainPath, undefined, { writableTreeRoot: botsRoot });
    expect(lanes).toHaveLength(1);
    expect(lanes[0]!.agentType).toBe('subagent');
    expect(lanes[0]!.task).toBeUndefined();
  });
});
