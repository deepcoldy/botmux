import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanJsonlFromFd } from '../src/services/jsonl-cursor.js';
import { __resetTodoStateCacheForTest } from '../src/services/todo-state.js';
import { __resetTranscriptResolverCacheForTest } from '../src/services/transcript-resolver.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';
import {
  __getTaskProgressCacheStatsForTest,
  __resetTaskProgressCacheForTest,
  __setScanJsonlFromFdForTest,
  __setSubagentCacheMaxForTest,
  collectDispatchedSubtopicProgress,
  parseNativeSubagents,
  readSessionNativeSubagents,
} from '../src/services/session-task-progress.js';

function jsonl(...entries: unknown[]): string {
  return `${entries.map(entry => JSON.stringify(entry)).join('\n')}\n`;
}

function claudeLaunch(id: string, description = `任务 ${id}`, timestamp = '2026-12-04T00:00:00.000Z') {
  return {
    type: 'assistant',
    timestamp,
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id, name: 'Agent', input: { description } }],
    },
  };
}

function claudeAsyncAck(id: string, agentId: string, timestamp = '2026-12-04T00:00:01.000Z') {
  return {
    type: 'user',
    timestamp,
    toolUseResult: { isAsync: true, status: 'async_launched', agentId },
    message: {
      role: 'user',
      content: [{
        type: 'tool_result',
        tool_use_id: id,
        content: `Async agent launched successfully.\nagentId: ${agentId}`,
      }],
    },
  };
}

function claudeTaskNotice(opts: {
  agentId: string;
  toolUseId?: string;
  status?: string;
  result?: string;
  timestamp?: string;
}) {
  return {
    type: 'queue-operation',
    operation: 'enqueue',
    timestamp: opts.timestamp ?? '2026-12-04T00:05:00.000Z',
    content: `<task-notification>\n<task-id>${opts.agentId}</task-id>\n`
      + (opts.toolUseId ? `<tool-use-id>${opts.toolUseId}</tool-use-id>\n` : '')
      + `<status>${opts.status ?? 'completed'}</status>\n`
      + (opts.result !== undefined ? `<result>${opts.result}</result>\n` : '')
      + `</task-notification>`,
  };
}

function claudeResume(agentId: string, timestamp = '2026-12-04T00:10:00.000Z') {
  return {
    type: 'user',
    timestamp,
    toolUseResult: { success: true, resumedAgentId: agentId, revivedAgentId: agentId },
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: `tu-resume-${timestamp}`, content: 'resumed' }],
    },
  };
}

function claudeTodoEntry(items: Array<{ content: string; status: 'pending' | 'in_progress' | 'completed' }>) {
  return {
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'tu-todo', name: 'TodoWrite', input: { todos: items } }],
    },
  };
}

function agyTodoEntry(steps: Array<{ title: string; status: 'done' | 'in_progress' | 'pending' }>) {
  return {
    type: 'PLANNER_RESPONSE',
    step_index: 1,
    tool_calls: [{ name: 'update_steps', args: { steps } }],
  };
}

function tryMkfifo(fifoPath: string): boolean {
  if (process.platform === 'win32') return false;
  try {
    execFileSync('mkfifo', [fifoPath], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

describe('session-task-progress storage hardening, cursor monotonicity, and fold bounds', () => {
  let root = '';
  const prevHome = process.env.HOME;
  const prevCodexHome = process.env.CODEX_HOME;
  const prevSessionDataDir = process.env.SESSION_DATA_DIR;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'task-progress-hardening-'));
    process.env.HOME = root;
    __resetTodoStateCacheForTest();
    __resetTaskProgressCacheForTest();
    __resetTranscriptResolverCacheForTest();
  });

  afterEach(() => {
    __resetTodoStateCacheForTest();
    __resetTaskProgressCacheForTest();
    __resetTranscriptResolverCacheForTest();
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    if (prevSessionDataDir === undefined) delete process.env.SESSION_DATA_DIR;
    else process.env.SESSION_DATA_DIR = prevSessionDataDir;
    if (root) rmSync(root, { recursive: true, force: true });
  });

  // ── 1. Single-fd symlink / FIFO / oversize hardening ─────────────────────

  it('rejects main transcript symlink, FIFO, and oversize (>32 MiB) files and evicts stale cache', () => {
    // Antigravity's resolver uses existsSync (which follows symlinks), so
    // readSessionNativeSubagents's own openSafeRegularFileFd is the real gate.
    const agySid = '11111111-2222-4333-8444-555555555555';
    const childConv = '11111111-2222-4333-8444-555555559999';
    const agyLogs = join(root, '.gemini', 'antigravity-cli', 'brain', agySid, '.system_generated', 'logs');
    mkdirSync(agyLogs, { recursive: true });
    const transcript = join(agyLogs, 'transcript_full.jsonl');
    const outsideSecret = join(root, 'outside-secret.jsonl');
    const agyEntries = (role: string) => jsonl(
      { type: 'PLANNER_RESPONSE', step_index: 1, tool_calls: [{ name: 'invoke_subagent', args: { Role: role } }] },
      { type: 'GENERIC', step_index: 2, content: JSON.stringify({ conversationId: childConv }) },
    );
    writeFileSync(outsideSecret, agyEntries('External secret task'));
    writeFileSync(transcript, agyEntries('Legitimate task'));

    const query = { cliId: 'antigravity' as const, sessionId: 'agy-main-sec', cliSessionId: agySid, fresh: true };

    // Positive control: regular transcript is read and cached.
    expect(readSessionNativeSubagents(query)).toMatchObject([{ id: childConv, title: 'Legitimate task', state: 'running' }]);
    expect(__getTaskProgressCacheStatsForTest(transcript).cacheSize).toBe(1);

    // Swap transcript to a symlink -> fail closed and clear cached entry.
    unlinkSync(transcript);
    symlinkSync(outsideSecret, transcript);
    expect(readSessionNativeSubagents(query)).toEqual([]);
    expect(__getTaskProgressCacheStatsForTest(transcript).cacheSize).toBe(0);

    // Restore regular file -> positive control works again.
    unlinkSync(transcript);
    writeFileSync(transcript, agyEntries('Restored task'));
    expect(readSessionNativeSubagents(query)).toMatchObject([{ id: childConv, title: 'Restored task', state: 'running' }]);
    expect(__getTaskProgressCacheStatsForTest(transcript).cacheSize).toBe(1);

    // Oversize sparse regular file (>32 MiB) -> fail closed and evict cache.
    truncateSync(transcript, 32 * 1024 * 1024 + 1);
    expect(readSessionNativeSubagents(query)).toEqual([]);
    expect(__getTaskProgressCacheStatsForTest(transcript).cacheSize).toBe(0);

    // FIFO -> non-blocking fail closed (must not hang).
    unlinkSync(transcript);
    if (tryMkfifo(transcript)) {
      expect(readSessionNativeSubagents(query)).toEqual([]);
      expect(__getTaskProgressCacheStatsForTest(transcript).cacheSize).toBe(0);
    }
  });

  it('blocks Antigravity child todos symlink escapes at every directory level and leaf', () => {
    const parentId = '01234567-89ab-4def-8123-456789ab0001';
    const childId = '11111111-2222-4333-8444-555555550002';
    const brainDir = join(root, '.gemini', 'antigravity-cli', 'brain');
    const parentLogs = join(brainDir, parentId, '.system_generated', 'logs');
    mkdirSync(parentLogs, { recursive: true });
    writeFileSync(join(parentLogs, 'transcript_full.jsonl'), jsonl(
      { type: 'PLANNER_RESPONSE', step_index: 1, tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Child Worker' } }] },
      { type: 'GENERIC', step_index: 2, content: JSON.stringify({ conversationId: childId }) },
    ));

    const outsideChild = join(root, 'outside-agy-child');
    const outsideLogs = join(outsideChild, '.system_generated', 'logs');
    mkdirSync(outsideLogs, { recursive: true });
    const outsideTranscript = join(outsideLogs, 'transcript_full.jsonl');
    writeFileSync(outsideTranscript, jsonl(agyTodoEntry([
      { title: 'Secret step 1', status: 'done' },
      { title: 'Secret step 2', status: 'in_progress' },
    ])));

    const query = { cliId: 'antigravity' as const, sessionId: 'agy-sec', cliSessionId: parentId };

    // Positive control: real directory chain enriches child todos.
    const realChildDir = join(brainDir, childId);
    const realSysDir = join(realChildDir, '.system_generated');
    const realLogsDir = join(realSysDir, 'logs');
    mkdirSync(realLogsDir, { recursive: true });
    writeFileSync(join(realLogsDir, 'transcript_full.jsonl'), jsonl(agyTodoEntry([
      { title: 'Step 1', status: 'done' },
      { title: 'Step 2', status: 'pending' },
    ])));
    expect(readSessionNativeSubagents(query)).toMatchObject([
      { id: childId, todos: { done: 1, total: 2 } },
    ]);

    // Attack 1: <brain>/<childId> is a symlink.
    rmSync(realChildDir, { recursive: true, force: true });
    symlinkSync(outsideChild, realChildDir);
    __resetTodoStateCacheForTest();
    expect(readSessionNativeSubagents(query)[0]?.todos).toBeUndefined();

    // Attack 2: <brain>/<childId>/.system_generated is a symlink.
    unlinkSync(realChildDir);
    mkdirSync(realChildDir, { recursive: true });
    symlinkSync(join(outsideChild, '.system_generated'), realSysDir);
    __resetTodoStateCacheForTest();
    expect(readSessionNativeSubagents(query)[0]?.todos).toBeUndefined();

    // Attack 3: <brain>/<childId>/.system_generated/logs is a symlink.
    unlinkSync(realSysDir);
    mkdirSync(realSysDir, { recursive: true });
    symlinkSync(outsideLogs, realLogsDir);
    __resetTodoStateCacheForTest();
    expect(readSessionNativeSubagents(query)[0]?.todos).toBeUndefined();

    // Attack 4: transcript_full.jsonl is a symlink while transcript.jsonl is regular ->
    // falls back safely to regular compact transcript without following the symlink.
    unlinkSync(realLogsDir);
    mkdirSync(realLogsDir, { recursive: true });
    symlinkSync(outsideTranscript, join(realLogsDir, 'transcript_full.jsonl'));
    writeFileSync(join(realLogsDir, 'transcript.jsonl'), jsonl(agyTodoEntry([
      { title: 'Compact 1', status: 'done' },
      { title: 'Compact 2', status: 'done' },
      { title: 'Compact 3', status: 'pending' },
    ])));
    __resetTodoStateCacheForTest();
    expect(readSessionNativeSubagents(query)).toMatchObject([
      { id: childId, todos: { done: 2, total: 3 } },
    ]);

    // Attack 5: both transcript_full.jsonl and transcript.jsonl are symlinks -> no todos.
    unlinkSync(join(realLogsDir, 'transcript.jsonl'));
    symlinkSync(outsideTranscript, join(realLogsDir, 'transcript.jsonl'));
    __resetTodoStateCacheForTest();
    expect(readSessionNativeSubagents(query)[0]?.todos).toBeUndefined();
  });

  it('hardens Claude subagents meta/jsonl reads against symlinks, oversize meta, FIFOs, and >16-file truncation', () => {
    const sessionId = '22222222-3333-4444-8555-666666666666';
    const projectDir = join(root, '.claude', 'projects', '-repo');
    const sessionDir = join(projectDir, sessionId);
    const subDir = join(sessionDir, 'subagents');
    mkdirSync(subDir, { recursive: true });

    const transcript = join(projectDir, `${sessionId}.jsonl`);
    writeFileSync(transcript, jsonl(
      claudeLaunch('tu-early', 'Early active child'),
      claudeLaunch('tu-late', 'Late active child'),
      claudeLaunch('tu-sym-meta', 'Symlink meta child'),
      claudeLaunch('tu-big-meta', 'Oversize meta child'),
      claudeLaunch('tu-sym-jsonl', 'Symlink jsonl child'),
    ));

    // Seed 36 unrelated historical meta files to exceed the old 16-file cap.
    for (let i = 0; i < 36; i++) {
      const idx = String(i).padStart(3, '0');
      writeFileSync(join(subDir, `agent-h-${idx}.meta.json`), JSON.stringify({ toolUseId: `tu-old-${idx}` }));
    }

    // Active child at the lexicographically earliest name and another at the latest name.
    writeFileSync(join(subDir, 'agent-000-early.meta.json'), JSON.stringify({ toolUseId: 'tu-early' }));
    writeFileSync(join(subDir, 'agent-000-early.jsonl'), jsonl(claudeTodoEntry([
      { content: 'Early 1', status: 'completed' },
      { content: 'Early 2', status: 'in_progress' },
    ])));

    writeFileSync(join(subDir, 'agent-zzz-late.meta.json'), JSON.stringify({ toolUseId: 'tu-late' }));
    writeFileSync(join(subDir, 'agent-zzz-late.jsonl'), jsonl(claudeTodoEntry([
      { content: 'Late 1', status: 'completed' },
      { content: 'Late 2', status: 'completed' },
      { content: 'Late 3', status: 'pending' },
    ])));

    // Outside targets for symlink tests.
    const outsideMeta = join(root, 'outside-sub.meta.json');
    const outsideJsonl = join(root, 'outside-sub.jsonl');
    writeFileSync(outsideMeta, JSON.stringify({ toolUseId: 'tu-sym-meta' }));
    writeFileSync(outsideJsonl, jsonl(claudeTodoEntry([{ content: 'Secret', status: 'completed' }])));

    // Symlink meta.json
    symlinkSync(outsideMeta, join(subDir, 'agent-sym-meta.meta.json'));
    writeFileSync(join(subDir, 'agent-sym-meta.jsonl'), jsonl(claudeTodoEntry([{ content: 'Should skip', status: 'completed' }])));

    // Oversize meta.json (> 256 KiB)
    writeFileSync(
      join(subDir, 'agent-big-meta.meta.json'),
      JSON.stringify({ toolUseId: 'tu-big-meta', pad: 'x'.repeat(270 * 1024) }),
    );
    writeFileSync(join(subDir, 'agent-big-meta.jsonl'), jsonl(claudeTodoEntry([{ content: 'Should skip', status: 'completed' }])));

    // Valid meta.json pointing to a symlinked subagent .jsonl
    writeFileSync(join(subDir, 'agent-sym-jsonl.meta.json'), JSON.stringify({ toolUseId: 'tu-sym-jsonl' }));
    symlinkSync(outsideJsonl, join(subDir, 'agent-sym-jsonl.jsonl'));

    // FIFO meta.json must not block.
    tryMkfifo(join(subDir, 'agent-fifo.meta.json'));

    const query = { cliId: 'claude-code' as const, sessionId, cwd: '/repo' };
    const children = readSessionNativeSubagents(query);
    const byId = new Map(children.map(c => [c.id, c]));

    expect(byId.get('tu-early')?.todos).toEqual({ done: 1, total: 2 });
    expect(byId.get('tu-late')?.todos).toEqual({ done: 2, total: 3 });
    expect(byId.get('tu-sym-meta')?.todos).toBeUndefined();
    expect(byId.get('tu-big-meta')?.todos).toBeUndefined();
    expect(byId.get('tu-sym-jsonl')?.todos).toBeUndefined();

    // Symlinked subagents directory must fail closed.
    const outsideSubDir = join(root, 'outside-subagents');
    mkdirSync(outsideSubDir, { recursive: true });
    writeFileSync(join(outsideSubDir, 'agent-000-early.meta.json'), JSON.stringify({ toolUseId: 'tu-early' }));
    writeFileSync(join(outsideSubDir, 'agent-000-early.jsonl'), jsonl(claudeTodoEntry([{ content: 'Escaped', status: 'completed' }])));
    rmSync(subDir, { recursive: true, force: true });
    symlinkSync(outsideSubDir, subDir);
    __resetTodoStateCacheForTest();
    const afterDirSymlink = readSessionNativeSubagents(query);
    expect(afterDirSymlink.find(c => c.id === 'tu-early')?.todos).toBeUndefined();

    // Symlinked <sessionId> parent directory must also fail closed.
    rmSync(sessionDir, { recursive: true, force: true });
    const outsideSessionDir = join(root, 'outside-session-dir');
    mkdirSync(join(outsideSessionDir, 'subagents'), { recursive: true });
    writeFileSync(join(outsideSessionDir, 'subagents', 'agent-000-early.meta.json'), JSON.stringify({ toolUseId: 'tu-early' }));
    writeFileSync(join(outsideSessionDir, 'subagents', 'agent-000-early.jsonl'), jsonl(claudeTodoEntry([{ content: 'Escaped', status: 'completed' }])));
    symlinkSync(outsideSessionDir, sessionDir);
    __resetTodoStateCacheForTest();
    expect(readSessionNativeSubagents(query).find(c => c.id === 'tu-early')?.todos).toBeUndefined();
  });

  it('rejects symlinked/oversize/FIFO dispatch JSON files and sanitizes malformed or prototype-polluting threadIds', () => {
    const dataDir = join(root, 'dispatch-data');
    mkdirSync(dataDir, { recursive: true });
    process.env.SESSION_DATA_DIR = dataDir;

    seedPersistedSessionRows(dataDir, 'cli_worker', {
      'sess-child': {
        sessionId: 'sess-child',
        larkAppId: 'cli_worker',
        chatId: 'oc_chat_1',
        rootMessageId: 'om_root_1',
        larkThreadId: 'omt_fallback_thread',
        cliId: 'codex',
        status: 'active',
      },
    });

    const validRegistry = {
      om_root_1: {
        orchSessionId: 'sess-orch',
        title: 'Dispatched child',
        kind: 'task',
        status: 'accepted',
        targetChatId: 'oc_chat_1',
        targetAppIds: ['cli_worker'],
        createdAt: '2026-12-01T00:00:00.000Z',
      },
    };
    const outsideRegistry = join(root, 'outside-dispatch.json');
    const outsideCards = join(root, 'outside-cards.json');
    writeFileSync(outsideRegistry, JSON.stringify(validRegistry));
    writeFileSync(outsideCards, JSON.stringify({
      'sess-orch': { threadIds: { om_root_1: 'omt_from_symlink' } },
    }));

    const regPath = join(dataDir, 'orchestrate-dispatch.json');
    const cardsPath = join(dataDir, 'dispatch-task-tree-cards.json');
    const baseOpts = {
      orchSessionId: 'sess-orch',
      dataDir,
      localAppIds: new Set(['cli_orch', 'cli_worker']),
      brand: 'feishu' as const,
    };

    // 1. Symlinked orchestrate-dispatch.json -> fail closed ([]).
    symlinkSync(outsideRegistry, regPath);
    expect(collectDispatchedSubtopicProgress(baseOpts)).toEqual([]);

    // 2. Oversize (>16 MiB) orchestrate-dispatch.json -> fail closed ([]).
    unlinkSync(regPath);
    writeFileSync(regPath, '');
    truncateSync(regPath, 16 * 1024 * 1024 + 1);
    expect(collectDispatchedSubtopicProgress(baseOpts)).toEqual([]);

    // 3. FIFO orchestrate-dispatch.json -> non-blocking fail closed ([]).
    unlinkSync(regPath);
    if (tryMkfifo(regPath)) {
      expect(collectDispatchedSubtopicProgress(baseOpts)).toEqual([]);
      unlinkSync(regPath);
    }

    // 4. Regular registry + symlinked cards file -> cards symlink ignored, falls back to session larkThreadId.
    writeFileSync(regPath, JSON.stringify(validRegistry));
    symlinkSync(outsideCards, cardsPath);
    const withSymlinkCards = collectDispatchedSubtopicProgress(baseOpts);
    expect(withSymlinkCards).toHaveLength(1);
    expect(withSymlinkCards[0]?.url).toContain('omt_fallback_thread');
    expect(withSymlinkCards[0]?.url).not.toContain('omt_from_symlink');

    // 5. Array-shaped threadIds must not crash or inject numeric keys; falls back to session larkThreadId.
    unlinkSync(cardsPath);
    writeFileSync(cardsPath, JSON.stringify({
      'sess-orch': { threadIds: ['omt_array_garbage', 123] },
    }));
    const withArrayThreadIds = collectDispatchedSubtopicProgress(baseOpts);
    expect(withArrayThreadIds).toHaveLength(1);
    expect(withArrayThreadIds[0]?.url).toContain('omt_fallback_thread');

    // 6. Object threadIds with prototype-pollution keys and non-string values -> sanitized safely, valid entry preserved.
    writeFileSync(cardsPath, '{"sess-orch":{"threadIds":{"__proto__":"omt_bad","constructor":"omt_bad","prototype":"omt_bad","om_num":42,"om_blank":"   ","om_root_1":"omt_safe_card_thread"}}}');
    const withSanitized = collectDispatchedSubtopicProgress(baseOpts);
    expect(withSanitized).toHaveLength(1);
    expect(withSanitized[0]?.url).toContain('omt_safe_card_thread');
    expect(({} as Record<string, unknown>).om_root_1).toBeUndefined();
  });

  // ── 2. Cursor footer clamping, overwrite/truncation recovery, and LRU ────

  it('clamps Cursor offset before trailing status footer so rewritten turns never drop subagent events', () => {
    const chatId = '33333333-4444-4555-8666-777777777777';
    const transcriptDir = join(root, '.cursor', 'projects', 'demo-proj', 'agent-transcripts', chatId);
    mkdirSync(transcriptDir, { recursive: true });
    const transcript = join(transcriptDir, `${chatId}.jsonl`);

    const line1 = `${JSON.stringify({
      role: 'assistant',
      message: {
        content: [{ type: 'tool_use', id: 'tu-cur-1', name: 'Task', input: { description: 'Cursor Turn 1' } }],
      },
    })}\n`;
    const footer1 = `${JSON.stringify({
      type: 'turn_ended',
      status: 'success',
      padding: 'a'.repeat(120),
    })}\n`;
    writeFileSync(transcript, line1 + footer1);

    const query = { cliId: 'cursor' as const, sessionId: chatId, cliSessionId: chatId };
    const turn1 = readSessionNativeSubagents(query);
    expect(turn1).toMatchObject([{ id: 'tu-cur-1', title: 'Cursor Turn 1', state: 'running' }]);

    // Verify offset was clamped to the start of the trailing footer (< file size).
    const statsAfterTurn1 = __getTaskProgressCacheStatsForTest(transcript).entry;
    expect(statsAfterTurn1?.cursorFooter).toBe(true);
    expect(statsAfterTurn1?.offset).toBe(Buffer.byteLength(line1, 'utf8'));
    expect(statsAfterTurn1?.offset).toBeLessThan(statSync(transcript).size);

    // Cursor truncates the trailing footer and writes Turn 2 starting at line1's end,
    // growing total size past the old file size.
    const line2 = `${JSON.stringify({
      role: 'assistant',
      message: {
        content: [{ type: 'tool_use', id: 'tu-cur-2', name: 'Task', input: { description: 'Cursor Turn 2' } }],
      },
    })}\n`;
    const footer2 = `${JSON.stringify({ type: 'turn_ended', status: 'success', turn: 2 })}\n`;
    writeFileSync(transcript, line1 + line2 + footer2);

    const turn2 = readSessionNativeSubagents(query);
    expect(turn2).toMatchObject([
      { id: 'tu-cur-1', title: 'Cursor Turn 1', state: 'running' },
      { id: 'tu-cur-2', title: 'Cursor Turn 2', state: 'running' },
    ]);
  });

  it('recovers via cold re-read on same-inode same-length overwrite and truncation-rewrite to larger size', () => {
    const sessionId = '44444444-5555-4666-8777-888888888888';
    const projectDir = join(root, '.claude', 'projects', '-repo');
    mkdirSync(projectDir, { recursive: true });
    const transcript = join(projectDir, `${sessionId}.jsonl`);
    const query = { cliId: 'claude-code' as const, sessionId, cwd: '/repo' };

    // 1. Same-inode same-length overwrite with changed mtimeMs.
    const contentA = jsonl(claudeLaunch('tu-same-a', 'Title Alpha 111111'));
    const contentB = jsonl(claudeLaunch('tu-same-b', 'Title Bravo 222222'));
    expect(Buffer.byteLength(contentA, 'utf8')).toBe(Buffer.byteLength(contentB, 'utf8'));

    writeFileSync(transcript, contentA);
    const t1 = new Date(Date.now() - 5_000);
    utimesSync(transcript, t1, t1);
    expect(readSessionNativeSubagents(query)).toMatchObject([{ id: 'tu-same-a', title: 'Title Alpha 111111' }]);

    // Overwrite in place (same inode, exact same byte length, newer mtime).
    writeFileSync(transcript, contentB);
    const t2 = new Date(Date.now() + 5_000);
    utimesSync(transcript, t2, t2);
    expect(readSessionNativeSubagents(query)).toMatchObject([{ id: 'tu-same-b', title: 'Title Bravo 222222' }]);

    // 2. Truncate & rewrite same inode to a LARGER size where byte (cached.offset - 1) is NOT 0x0a.
    const oldOffset = __getTaskProgressCacheStatsForTest(transcript).entry?.offset ?? 0;
    expect(oldOffset).toBeGreaterThan(0);
    const longSingleLine = jsonl(
      claudeLaunch('tu-rewritten-1', `Long rewritten line ${'Z'.repeat(oldOffset + 40)}`),
      claudeLaunch('tu-rewritten-2', 'Second rewritten child'),
    );
    expect(Buffer.byteLength(longSingleLine, 'utf8')).toBeGreaterThan(oldOffset);
    expect(Buffer.from(longSingleLine, 'utf8')[oldOffset - 1]).not.toBe(0x0a);

    writeFileSync(transcript, longSingleLine);
    expect(readSessionNativeSubagents(query)).toMatchObject([
      { id: 'tu-rewritten-1' },
      { id: 'tu-rewritten-2', title: 'Second rewritten child' },
    ]);
  });

  it('preserves enrichNativeSubagentTodos when incremental scan fails or returns a non-monotonic offset', () => {
    const sessionId = '55555555-6666-4777-8888-999999999999';
    const projectDir = join(root, '.claude', 'projects', '-repo');
    const subDir = join(projectDir, sessionId, 'subagents');
    mkdirSync(subDir, { recursive: true });
    const transcript = join(projectDir, `${sessionId}.jsonl`);

    writeFileSync(join(subDir, 'agent-1.meta.json'), JSON.stringify({ toolUseId: 'tu-e1' }));
    writeFileSync(join(subDir, 'agent-1.jsonl'), jsonl(claudeTodoEntry([
      { content: 'E1 step 1', status: 'completed' },
      { content: 'E1 step 2', status: 'in_progress' },
    ])));
    writeFileSync(join(subDir, 'agent-2.meta.json'), JSON.stringify({ toolUseId: 'tu-e2' }));
    writeFileSync(join(subDir, 'agent-2.jsonl'), jsonl(claudeTodoEntry([
      { content: 'E2 step 1', status: 'completed' },
      { content: 'E2 step 2', status: 'completed' },
      { content: 'E2 step 3', status: 'pending' },
    ])));

    writeFileSync(transcript, jsonl(claudeLaunch('tu-e1', 'Enrich child 1')));
    const query = { cliId: 'claude-code' as const, sessionId, cwd: '/repo' };
    expect(readSessionNativeSubagents(query)).toMatchObject([
      { id: 'tu-e1', todos: { done: 1, total: 2 } },
    ]);

    // Case A: incremental scan throws/errors -> fallback cold read must still enrich todos.
    writeFileSync(transcript, jsonl(claudeLaunch('tu-e2', 'Enrich child 2')), { flag: 'a' });
    let injectedScanCalls = 0;
    __setScanJsonlFromFdForTest((fd, fromOffset, opts) => {
      injectedScanCalls++;
      if (injectedScanCalls === 1 && fromOffset > 0) {
        opts?.onError?.(new Error('simulated transient read failure'));
        return null;
      }
      return scanJsonlFromFd(fd, fromOffset, opts);
    });
    const recoveredFromError = readSessionNativeSubagents(query);
    expect(injectedScanCalls).toBe(2);
    expect(recoveredFromError).toMatchObject([
      { id: 'tu-e1', todos: { done: 1, total: 2 } },
      { id: 'tu-e2', todos: { done: 2, total: 3 } },
    ]);

    // Case B: incremental scan returns a regressed (non-monotonic) offset -> fallback cold read recovers & enriches.
    writeFileSync(transcript, jsonl(claudeLaunch('tu-e3', 'Enrich child 3')), { flag: 'a' });
    let nonMonotonicCalls = 0;
    __setScanJsonlFromFdForTest((fd, fromOffset, opts) => {
      nonMonotonicCalls++;
      if (nonMonotonicCalls === 1 && fromOffset > 0) {
        return { newOffset: fromOffset - 5, pendingTail: '' };
      }
      return scanJsonlFromFd(fd, fromOffset, opts);
    });
    const recoveredFromRegress = readSessionNativeSubagents(query);
    expect(nonMonotonicCalls).toBe(2);
    expect(recoveredFromRegress).toMatchObject([
      { id: 'tu-e1', todos: { done: 1, total: 2 } },
      { id: 'tu-e2', todos: { done: 2, total: 3 } },
      { id: 'tu-e3' },
    ]);
  });

  it('evicts the least-recently-used session rather than the earliest-inserted hot session (true LRU)', () => {
    __setSubagentCacheMaxForTest(3);
    const projectDir = join(root, '.claude', 'projects', '-repo');
    mkdirSync(projectDir, { recursive: true });

    const sids = [
      'aaaaaaaa-0000-4000-8000-000000000001',
      'aaaaaaaa-0000-4000-8000-000000000002',
      'aaaaaaaa-0000-4000-8000-000000000003',
      'aaaaaaaa-0000-4000-8000-000000000004',
    ] as const;
    const paths = sids.map(sid => {
      const p = join(projectDir, `${sid}.jsonl`);
      writeFileSync(p, jsonl(claudeLaunch(`tu-${sid.slice(-1)}`)));
      return p;
    });

    readSessionNativeSubagents({ cliId: 'claude-code', sessionId: sids[0], cwd: '/repo' });
    readSessionNativeSubagents({ cliId: 'claude-code', sessionId: sids[1], cwd: '/repo' });
    readSessionNativeSubagents({ cliId: 'claude-code', sessionId: sids[2], cwd: '/repo' });
    expect(__getTaskProgressCacheStatsForTest().keys).toEqual([paths[0], paths[1], paths[2]]);

    // Touch session 0 again (cache hit) -> must move to MRU tail.
    readSessionNativeSubagents({ cliId: 'claude-code', sessionId: sids[0], cwd: '/repo' });
    expect(__getTaskProgressCacheStatsForTest().keys).toEqual([paths[1], paths[2], paths[0]]);

    // Loading session 3 must evict session 1 (LRU), keeping hot session 0 cached.
    readSessionNativeSubagents({ cliId: 'claude-code', sessionId: sids[3], cwd: '/repo' });
    const stats = __getTaskProgressCacheStatsForTest();
    expect(stats.cacheSize).toBe(3);
    expect(stats.keys).toEqual([paths[2], paths[0], paths[3]]);
  });

  // ── 3. State machine idempotency & bounded fold memory ───────────────────

  it('keeps Claude duplicate tool_use idempotent so items and byAgentId never split', () => {
    const firstLaunch = claudeLaunch('tu-dup', '');
    const ack = claudeAsyncAck('tu-dup', 'ag-dup');
    const duplicateLaunch = claudeLaunch('tu-dup', '回放补全的标题');
    const completionByAgentIdOnly = claudeTaskNotice({ agentId: 'ag-dup', status: 'completed' });

    // Duplicate tool_use before completion must not orphan the byAgentId entry.
    expect(parseNativeSubagents([firstLaunch, ack, duplicateLaunch, completionByAgentIdOnly], 'claude')).toEqual([
      { kind: 'subagent', id: 'tu-dup', title: '回放补全的标题', state: 'done' },
    ]);

    // Duplicate tool_use after completion must not regress a settled item back to running.
    expect(parseNativeSubagents([firstLaunch, ack, completionByAgentIdOnly, duplicateLaunch], 'claude')).toEqual([
      { kind: 'subagent', id: 'tu-dup', title: '回放补全的标题', state: 'done' },
    ]);
  });

  it('clears orphaned Antigravity pending launches across explicit USER_INPUT turns and bounds queue size', () => {
    const conv2 = 'bbbbbbbb-2222-4333-8444-555555555555';
    const entries = [
      // Turn 1: invoke_subagent fails without ever emitting a GENERIC conversationId.
      {
        type: 'PLANNER_RESPONSE',
        step_index: 1,
        tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Failed Turn 1 Launch', TypeName: 'stale-role' } }],
      },
      // Turn 2: explicit user turn must discard Turn 1's unmatched launch.
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'next turn' },
      {
        type: 'PLANNER_RESPONSE',
        step_index: 10,
        tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Fresh Turn 2 Launch', TypeName: 'builder' } }],
      },
      // GENERIC without step_index falls back to queue head — must bind Fresh Turn 2 Launch.
      { type: 'GENERIC', content: JSON.stringify({ conversationId: conv2 }) },
    ];
    expect(parseNativeSubagents(entries, 'antigravity')).toEqual([
      { kind: 'subagent', id: conv2, title: 'Fresh Turn 2 Launch', assignee: 'builder', state: 'running' },
    ]);

    // Queue cap under repeated failed launches in a single turn.
    const agySid = '66666666-7777-4888-8999-aaaaaaaaaaaa';
    const logs = join(root, '.gemini', 'antigravity-cli', 'brain', agySid, '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    const fullPath = join(logs, 'transcript_full.jsonl');
    const failedLaunches = Array.from({ length: 120 }, (_, i) => ({
      type: 'PLANNER_RESPONSE',
      step_index: i + 1,
      tool_calls: [{ name: 'invoke_subagent', args: { Role: `Failed ${i}` } }],
    }));
    writeFileSync(fullPath, jsonl(...failedLaunches));
    readSessionNativeSubagents({ cliId: 'antigravity', sessionId: 'agy-bound', cliSessionId: agySid });
    const stats = __getTaskProgressCacheStatsForTest(fullPath).entry;
    expect(stats?.agyPendingLaunchesLength).toBeLessThanOrEqual(64);
  });

  it('bounds Codex fold state, cleans stale bindCodexSubagent keys, and preserves active running rows under high volume', () => {
    process.env.CODEX_HOME = join(root, 'codex-home');
    const day = join(process.env.CODEX_HOME, 'sessions', '2026', '12', '20');
    mkdirSync(day, { recursive: true });
    const cliSessionId = '77777777-8888-4999-8aaa-bbbbbbbbbbbb';
    const rollout = join(day, `rollout-2026-12-20T01-00-00-${cliSessionId}.jsonl`);

    const activeThreadId = '019f7f6f-af03-75e1-a29a-000000000000';
    const histThreadId = (i: number) => `019f7f6f-af03-75e1-a29a-${(i + 1).toString(16).padStart(12, '0')}`;

    const lines: unknown[] = [
      { type: 'session_meta', payload: { id: cliSessionId, cwd: '/repo' } },
      // 1 active running subagent spawned at the very beginning — must never be evicted!
      {
        type: 'response_item',
        payload: {
          type: 'function_call',
          name: 'spawn_agent',
          call_id: 'call-active-0',
          arguments: JSON.stringify({ task_name: 'Long Running Active' }),
        },
      },
      {
        type: 'response_item',
        payload: { type: 'function_call_output', call_id: 'call-active-0', output: '{}' },
      },
      {
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          item: {
            type: 'SubAgentActivity',
            kind: 'started',
            id: 'call-active-0',
            agent_thread_id: activeThreadId,
            agent_path: '/root/long_running_active',
          },
        },
      },
    ];

    // 700 settled subagents (with callId -> threadId rebinding) + 1200 message/interacted aux events.
    for (let i = 0; i < 700; i++) {
      const callId = `call-hist-${i}`;
      const threadId = histThreadId(i);
      lines.push(
        {
          type: 'response_item',
          payload: {
            type: 'function_call',
            name: 'spawn_agent',
            call_id: callId,
            arguments: JSON.stringify({ task_name: `Historical ${i}` }),
          },
        },
        {
          type: 'response_item',
          payload: { type: 'function_call_output', call_id: callId, output: '{}' },
        },
        {
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            item: {
              type: 'SubAgentActivity',
              kind: 'started',
              id: callId,
              agent_thread_id: threadId,
              agent_path: `/root/hist_${i}`,
            },
          },
        },
        {
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            item: {
              type: 'SubAgentActivity',
              kind: 'completed',
              id: `done-${i}`,
              agent_thread_id: threadId,
            },
          },
        },
      );
    }

    for (let i = 0; i < 1200; i++) {
      lines.push(
        {
          type: 'response_item',
          payload: {
            type: 'function_call',
            name: 'send_message',
            call_id: `msg-${i}`,
            arguments: JSON.stringify({ task: 'ping' }),
          },
        },
        {
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            item: {
              type: 'SubAgentActivity',
              kind: 'interacted',
              id: `interacted-${i}`,
              agent_thread_id: activeThreadId,
            },
          },
        },
      );
    }

    writeFileSync(rollout, jsonl(...lines));
    const children = readSessionNativeSubagents({
      cliId: 'codex',
      sessionId: 'codex-bounded',
      cliSessionId,
      cwd: '/repo',
    });

    // Display window still shows the 12 most recent items cleanly.
    expect(children).toHaveLength(12);
    expect(children[children.length - 1]).toMatchObject({ id: histThreadId(699), state: 'done' });

    // Internal fold structures remain strictly bounded.
    const stats = __getTaskProgressCacheStatsForTest(rollout).entry;
    expect(stats?.itemsSize).toBeLessThanOrEqual(512);
    expect(stats?.byAgentIdSize).toBeLessThanOrEqual(1024);
    expect(stats?.codexSpawnCallsSize).toBeLessThanOrEqual(1024);
    expect(stats?.codexMessageCallsSize).toBeLessThanOrEqual(1024);
    expect(stats?.codexSeenInteractedSize).toBeLessThanOrEqual(1024);

    // Active running child survived eviction and can still be closed via its live threadId,
    // while its stale callId key was cleaned on rebind (so close_agent by call-active-0 is a no-op).
    writeFileSync(rollout, jsonl({
      type: 'response_item',
      payload: {
        type: 'function_call',
        name: 'close_agent',
        call_id: 'close-stale-callid',
        arguments: JSON.stringify({ target: 'call-active-0' }),
      },
    }), { flag: 'a' });
    // After a new turn starts, only running children remain visible — active-0 must STILL be running!
    writeFileSync(rollout, jsonl({
      type: 'event_msg',
      payload: { type: 'task_started', turn_id: 'turn-verify-active' },
    }), { flag: 'a' });
    expect(readSessionNativeSubagents({
      cliId: 'codex',
      sessionId: 'codex-bounded',
      cliSessionId,
      cwd: '/repo',
    })).toEqual([
      { kind: 'subagent', id: activeThreadId, title: 'Long Running Active', state: 'running' },
    ]);
  });

  it('bounds Claude fold items and per-item notificationGenerations while keeping active running agents intact', () => {
    const sessionId = '88888888-9999-4aaa-8bbb-cccccccccccc';
    const projectDir = join(root, '.claude', 'projects', '-repo');
    mkdirSync(projectDir, { recursive: true });
    const transcript = join(projectDir, `${sessionId}.jsonl`);

    const lines: unknown[] = [
      claudeLaunch('tu-keep-running', 'Long running Claude child'),
      claudeAsyncAck('tu-keep-running', 'ag-keep-running'),
      // Repeatedly resumed & settled agent to stress notificationGenerations bound.
      claudeLaunch('tu-many-resumes', 'Resumed agent'),
      claudeAsyncAck('tu-many-resumes', 'ag-many-resumes'),
    ];
    for (let g = 0; g < 90; g++) {
      const tsNotice = new Date(Date.parse('2026-12-04T01:00:00.000Z') + g * 120_000).toISOString();
      const tsResume = new Date(Date.parse('2026-12-04T01:01:00.000Z') + g * 120_000).toISOString();
      lines.push(claudeTaskNotice({
        agentId: 'ag-many-resumes',
        toolUseId: 'tu-many-resumes',
        result: `gen-${g}`,
        timestamp: tsNotice,
      }));
      if (g < 89) lines.push(claudeResume('ag-many-resumes', tsResume));
    }

    // 700 settled synchronous tasks to stress items bound.
    for (let i = 0; i < 700; i++) {
      const id = `tu-settled-${i}`;
      lines.push(
        claudeLaunch(id, `Settled ${i}`),
        {
          type: 'user',
          timestamp: '2026-12-04T00:02:00.000Z',
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] },
        },
      );
    }

    writeFileSync(transcript, jsonl(...lines));
    const query = { cliId: 'claude-code' as const, sessionId, cwd: '/repo' };

    const all = readSessionNativeSubagents(query);
    expect(all).toHaveLength(12);
    expect(all[all.length - 1]).toMatchObject({ id: 'tu-settled-699', state: 'done' });

    const stats = __getTaskProgressCacheStatsForTest(transcript).entry;
    expect(stats?.itemsSize).toBeLessThanOrEqual(512);
    expect(stats?.byAgentIdSize).toBeLessThanOrEqual(1024);
    expect(stats?.maxNotificationGenerationsSize).toBeLessThanOrEqual(64);

    // Filtering by a future turnStartedAtMs proves tu-keep-running was never evicted.
    const activeOnly = readSessionNativeSubagents({
      ...query,
      turnStartedAtMs: Date.parse('2026-12-05T00:00:00.000Z'),
    });
    expect(activeOnly).toEqual([
      { kind: 'subagent', id: 'tu-keep-running', title: 'Long running Claude child', state: 'running' },
    ]);
  });
});
