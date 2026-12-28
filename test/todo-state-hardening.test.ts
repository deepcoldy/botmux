import {
  appendFileSync,
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  __resetTodoStateCacheForTest,
  __setTodoStateCacheMaxEntriesForTest,
  finalizeTodoFold,
  foldTodoEntry,
  newTodoFoldState,
  parseOpenTodos,
  readOpenTodosFromPath,
  readSessionOpenTodos,
  todoSnapshotFromEntry,
} from '../src/services/todo-state.js';
import { __resetTranscriptResolverCacheForTest } from '../src/services/transcript-resolver.js';

const claudeTodoEntry = (
  todos: Array<Record<string, unknown>>,
  timestamp?: string,
) => ({
  type: 'assistant',
  ...(timestamp ? { timestamp } : {}),
  message: {
    role: 'assistant',
    content: [
      { type: 'tool_use', id: 'tu_todo', name: 'TodoWrite', input: { todos } },
    ],
  },
});

const claudeTaskCreate = (id: string, subject: unknown, timestamp?: string) => ({
  type: 'assistant',
  ...(timestamp ? { timestamp } : {}),
  message: {
    role: 'assistant',
    content: [
      { type: 'tool_use', id, name: 'TaskCreate', input: { subject } },
    ],
  },
});

const claudeTaskResult = (toolUseId: string, taskNo: number, timestamp?: string) => ({
  type: 'user',
  ...(timestamp ? { timestamp } : {}),
  message: {
    role: 'user',
    content: [
      { type: 'tool_result', tool_use_id: toolUseId, content: `Task #${taskNo} created successfully` },
    ],
  },
});

const claudeTaskUpdate = (
  taskId: string,
  status: string,
  extra: Record<string, unknown> = {},
  timestamp?: string,
) => ({
  type: 'assistant',
  ...(timestamp ? { timestamp } : {}),
  message: {
    role: 'assistant',
    content: [
      { type: 'tool_use', id: `tu_upd_${taskId}_${status}`, name: 'TaskUpdate', input: { taskId, status, ...extra } },
    ],
  },
});

const codexPlanEntry = (plan: unknown, timestamp?: unknown) => ({
  type: 'response_item',
  ...(timestamp !== undefined ? { timestamp } : {}),
  payload: {
    type: 'function_call',
    name: 'update_plan',
    arguments: { plan },
  },
});

const qoderTodoEntry = (todos: Array<Record<string, unknown>>) => ({
  type: 'assistant',
  isSidechain: false,
  message: {
    role: 'assistant',
    content: [
      { type: 'tool_use', id: 'q_todo', name: 'TodoWrite', input: { todos } },
    ],
  },
});

const qoderTaskCreate = (id: string, subject: unknown) => ({
  type: 'assistant',
  isSidechain: false,
  message: {
    role: 'assistant',
    content: [
      { type: 'tool_use', id, name: 'TaskCreate', input: { subject } },
    ],
  },
});

const qoderTaskResult = (toolUseId: string, taskNo: number) => ({
  type: 'user',
  isSidechain: false,
  message: {
    role: 'user',
    content: [
      { type: 'tool_result', tool_use_id: toolUseId, content: `Task #${taskNo} created` },
    ],
  },
});

const qoderTaskUpdate = (taskId: string, input: Record<string, unknown>) => ({
  type: 'assistant',
  isSidechain: false,
  message: {
    role: 'assistant',
    content: [
      { type: 'tool_use', id: `q_upd_${taskId}`, name: 'TaskUpdate', input: { taskId, ...input } },
    ],
  },
});

describe('todo-state hardening: malformed JSON safety & prototype isolation', () => {
  it('never throws TypeError on JSON objects with null toString/valueOf across all dialects', () => {
    const poisonedClaude = JSON.parse(
      '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"TodoWrite","input":{"todos":[{"content":{"toString":null},"status":"pending"},{"content":"Real step","status":"completed"}]}}]}}',
    );
    expect(() => todoSnapshotFromEntry(poisonedClaude, 'claude')).not.toThrow();
    expect(parseOpenTodos([poisonedClaude], 'claude')).toEqual({
      total: 2,
      done: 1,
      remaining: 1,
      hasInProgress: false,
      items: [
        { status: 'pending', text: '' },
        { status: 'completed', text: 'Real step' },
      ],
    });

    const poisonedCodex = JSON.parse(
      '{"type":"response_item","timestamp":{"toString":null},"payload":{"type":"function_call","name":"update_plan","arguments":{"plan":[{"step":{"toString":null},"status":"in_progress"},{"step":"Keep step","status":"pending"}]}}}',
    );
    const codexState = newTodoFoldState('codex');
    expect(() => foldTodoEntry(codexState, poisonedCodex)).not.toThrow();
    expect(codexState.planAtMs).toBeUndefined();
    expect(finalizeTodoFold(codexState)).toEqual({
      total: 2,
      done: 0,
      remaining: 2,
      hasInProgress: true,
      items: [
        { status: 'in_progress', text: '' },
        { status: 'pending', text: 'Keep step' },
      ],
    });

    const poisonedAntigravity = JSON.parse(
      '{"type":"PLANNER_RESPONSE","tool_calls":[{"name":"update_steps","args":{"steps":[{"title":{"toString":null},"status":"pending"},{"title":"AG step","status":"done"}]}}]}',
    );
    expect(todoSnapshotFromEntry(poisonedAntigravity, 'antigravity')).toEqual({
      total: 2,
      done: 1,
      remaining: 1,
      hasInProgress: false,
      items: [
        { status: 'pending', text: '' },
        { status: 'completed', text: 'AG step' },
      ],
    });

    const poisonedQoder = JSON.parse(
      '{"type":"assistant","isSidechain":false,"message":{"content":[{"type":"tool_use","name":"TodoWrite","input":{"todos":[{"content":{"toString":null},"subject":"Fallback text","status":"pending"},{"content":{"valueOf":null},"status":"completed"}]}}]}}',
    );
    expect(todoSnapshotFromEntry(poisonedQoder, 'qoder')).toEqual({
      total: 2,
      done: 1,
      remaining: 1,
      hasInProgress: false,
      items: [
        { status: 'pending', text: 'Fallback text' },
        { status: 'completed', text: '' },
      ],
    });

    const nullProtoObj = Object.create(null);
    expect(() => parseOpenTodos([
      claudeTaskCreate('c1', nullProtoObj),
      claudeTaskResult('c1', 1),
    ], 'claude')).not.toThrow();
    expect(parseOpenTodos([
      claudeTaskCreate('c1', nullProtoObj),
      claudeTaskResult('c1', 1),
    ], 'claude')).toEqual({
      total: 1,
      done: 0,
      remaining: 1,
      hasInProgress: false,
      items: [{ status: 'pending', text: '' }],
    });

    expect(parseOpenTodos([
      qoderTaskCreate('qc1', { toString: null }),
      qoderTaskResult('qc1', 1),
    ], 'qoder')).toEqual({
      total: 1,
      done: 0,
      remaining: 1,
      hasInProgress: false,
      items: [{ status: 'pending', text: '' }],
    });
  });

  it('rejects prototype-inherited properties and non-plain objects across all dialects', () => {
    const spoofedItem = Object.create({ status: 'completed', content: 'spoofed', step: 'spoofed', title: 'spoofed' });
    expect(todoSnapshotFromEntry(claudeTodoEntry([spoofedItem]), 'claude')).toBeNull();
    expect(todoSnapshotFromEntry(codexPlanEntry([spoofedItem]), 'codex')).toBeNull();
    expect(todoSnapshotFromEntry({
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'update_steps', args: { steps: [spoofedItem] } }],
    }, 'antigravity')).toBeNull();
    expect(todoSnapshotFromEntry(qoderTodoEntry([spoofedItem]), 'qoder')).toBeNull();

    const spoofedEntry = Object.create(claudeTodoEntry([{ content: 'spoofed', status: 'completed' }]));
    expect(todoSnapshotFromEntry(spoofedEntry, 'claude')).toBeNull();
    expect(parseOpenTodos([spoofedEntry], 'claude')).toBeNull();

    const spoofedBlock = Object.create({
      type: 'tool_use',
      name: 'TodoWrite',
      input: { todos: [{ content: 'spoofed', status: 'completed' }] },
    });
    expect(todoSnapshotFromEntry({
      type: 'assistant',
      message: { content: [spoofedBlock] },
    }, 'claude')).toBeNull();

    const spoofedInput = Object.create({ todos: [{ content: 'spoofed', status: 'completed' }] });
    expect(todoSnapshotFromEntry({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', name: 'TodoWrite', input: spoofedInput }] },
    }, 'claude')).toBeNull();

    // Non-plain objects such as Date / RegExp are rejected as args/input objects
    expect(todoSnapshotFromEntry({
      type: 'response_item',
      payload: { type: 'function_call', name: 'update_plan', arguments: new Date() },
    }, 'codex')).toBeNull();
  });
});

describe('todo-state hardening: linear complexity & bounded memory DoS guards', () => {
  it('caps summarized items at 500 with consistent total/done/remaining across dialects', () => {
    const manyTodos = Array.from({ length: 1200 }, (_, i) => ({
      content: `step ${i}`,
      status: i % 2 === 0 ? 'completed' : 'pending',
    }));
    const claudeSnap = todoSnapshotFromEntry(claudeTodoEntry(manyTodos), 'claude');
    expect(claudeSnap).not.toBeNull();
    expect(claudeSnap!.total).toBe(500);
    expect(claudeSnap!.items).toHaveLength(500);
    expect(claudeSnap!.done).toBe(250);
    expect(claudeSnap!.remaining).toBe(250);

    const codexSnap = todoSnapshotFromEntry(
      codexPlanEntry(manyTodos.map(t => ({ step: t.content, status: t.status }))),
      'codex',
    );
    expect(codexSnap!.total).toBe(500);
    expect(codexSnap!.items).toHaveLength(500);
  });

  it('keeps snapshotCompletionTimes strictly linear across repeated 500-duplicate rewrites', () => {
    const t0 = Date.parse('2026-08-10T10:00:00Z');
    const state = newTodoFoldState('claude');
    const dupes = Array.from({ length: 500 }, () => ({ content: 'same-step', status: 'completed' }));

    const start = performance.now();
    for (let round = 0; round < 160; round++) {
      foldTodoEntry(state, claudeTodoEntry(dupes, new Date(t0 + round * 1000).toISOString()));
    }
    const elapsedMs = performance.now() - start;

    // O(K) completes in ~10-40ms; quadratic array-spread copy takes seconds on the same workload.
    expect(elapsedMs).toBeLessThan(800);
    // All 500 items inherited the first round's completion timestamp (t0), so sinceMs = t0 + 1 filters all out.
    expect(finalizeTodoFold(state, t0 + 1)).toBeNull();
    expect(finalizeTodoFold(state)?.total).toBe(500);
  });

  it('distinguishes >512-char tasks while bounding stored identity keys and task text', () => {
    const turn2 = Date.parse('2026-08-10T10:00:00Z');
    const sharedPrefix = 'x'.repeat(2000);
    const longA = `${sharedPrefix}A`;
    const longB = `${sharedPrefix}B`;

    const state = newTodoFoldState('claude');
    foldTodoEntry(state, claudeTaskCreate('cA', longA, new Date(turn2 - 9000).toISOString()));
    foldTodoEntry(state, claudeTaskResult('cA', 1, new Date(turn2 - 8500).toISOString()));
    foldTodoEntry(state, claudeTaskUpdate('1', 'completed', {}, new Date(turn2 - 8000).toISOString()));
    foldTodoEntry(state, claudeTodoEntry([{ content: longB, status: 'completed' }], new Date(turn2 + 1000).toISOString()));

    // longB differs from longA only at char 2001: must NOT inherit longA's earlier completion time.
    const scoped = finalizeTodoFold(state, turn2);
    expect(scoped).not.toBeNull();
    expect(scoped!.total).toBe(1);
    expect(scoped!.done).toBe(1);

    // Stored identity keys stay bounded (<= 512 chars) even for 2001-char inputs.
    for (const key of state.snapshotFullTexts ?? []) {
      expect(key.length).toBeLessThanOrEqual(512);
    }
  });

  it('bounds pendingCreate, tracked tasks, and reopenOrder maps against unbounded growth', () => {
    const state = newTodoFoldState('claude');

    // Flood 700 unacknowledged TaskCreate calls -> pendingCreate capped at 512, oldest evicted.
    for (let i = 0; i < 700; i++) {
      foldTodoEntry(state, claudeTaskCreate(`pending-${i}`, `Pending ${i}`));
    }
    expect(state.claudeTasks!.pendingCreate.size).toBeLessThanOrEqual(512);
    // Oldest pending-0 was evicted, so its tool_result no longer creates a task.
    foldTodoEntry(state, claudeTaskResult('pending-0', 9000));
    expect(state.claudeTasks!.tasks.has('9000')).toBe(false);
    // Newest pending-699 is still present and creates cleanly.
    foldTodoEntry(state, claudeTaskResult('pending-699', 9001));
    expect(state.claudeTasks!.tasks.has('9001')).toBe(true);

    // Flood 1100 created tasks -> tracked tasks capped at 1024; updating & deleting existing task still work.
    for (let i = 1; i <= 1100; i++) {
      foldTodoEntry(state, claudeTaskCreate(`mk-${i}`, `Task ${i}`));
      foldTodoEntry(state, claudeTaskResult(`mk-${i}`, i));
    }
    expect(state.claudeTasks!.tasks.size).toBe(1024);
    foldTodoEntry(state, claudeTaskUpdate('1', 'completed'));
    expect(state.claudeTasks!.tasks.get('1')?.status).toBe('completed');
    foldTodoEntry(state, claudeTaskUpdate('1', 'deleted'));
    expect(state.claudeTasks!.tasks.has('1')).toBe(false);
    expect(state.claudeTasks!.tasks.size).toBe(1023);

    // Flood 2500 distinct reopened items -> snapshotReopenOrder capped at 2048.
    for (let batch = 0; batch < 10; batch++) {
      const todos = Array.from({ length: 250 }, (_, j) => ({
        content: `reopen-${batch}-${j}`,
        status: 'in_progress',
      }));
      foldTodoEntry(state, claudeTodoEntry(todos));
    }
    expect(state.snapshotReopenOrder!.size).toBeLessThanOrEqual(2048);
  });
});

describe('todo-state hardening: monotonic block ordering & Qoder guards', () => {
  it('never suffers block order collisions when a previous Claude entry has >1_000_000 content items', () => {
    const state = newTodoFoldState('claude');
    foldTodoEntry(state, claudeTaskCreate('c1', 'Step A'));
    foldTodoEntry(state, claudeTaskResult('c1', 1));

    // Entry with >1_000_000 filler blocks followed by a TodoWrite block at the tail.
    const hugeContent = new Array<unknown>(1_000_005);
    hugeContent[1_000_004] = {
      type: 'tool_use',
      id: 'tw_tail',
      name: 'TodoWrite',
      input: { todos: [{ content: 'Stale snapshot', status: 'pending' }] },
    };
    foldTodoEntry(state, { type: 'assistant', message: { content: hugeContent } });

    // Next entry updates Task #1 to completed -> MUST strictly outrank the earlier huge entry.
    foldTodoEntry(state, claudeTaskUpdate('1', 'completed'));

    expect(finalizeTodoFold(state)).toEqual({
      total: 1,
      done: 1,
      remaining: 0,
      hasInProgress: false,
      items: [{ status: 'completed', text: 'Step A' }],
    });
  });

  it('ignores unknown-ID Qoder TaskUpdate deletes and updates so valid snapshots stay intact', () => {
    const entries = [
      qoderTodoEntry([{ content: 'Ship parser fix', status: 'in_progress' }]),
      qoderTaskUpdate('999', { status: 'deleted' }),
      qoderTaskUpdate('998', { status: 'in_progress' }),
      qoderTaskUpdate('997', { status: 'completed', subject: 'Ghost task' }),
    ];
    expect(parseOpenTodos(entries, 'qoder')).toEqual({
      total: 1,
      done: 0,
      remaining: 1,
      hasInProgress: true,
      items: [{ status: 'in_progress', text: 'Ship parser fix' }],
    });
  });

  it('uses per-block order LWW within a single Qoder entry for [TodoWrite, TaskUpdate] and reverse', () => {
    const taskWins = parseOpenTodos([
      qoderTaskCreate('qc1', 'Task A'),
      qoderTaskResult('qc1', 1),
      {
        type: 'assistant',
        isSidechain: false,
        message: {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'qtw', name: 'TodoWrite', input: { todos: [{ content: 'Snap', status: 'pending' }] } },
            { type: 'tool_use', id: 'qtu', name: 'TaskUpdate', input: { taskId: '1', status: 'completed' } },
          ],
        },
      },
    ], 'qoder');
    expect(taskWins).toEqual({
      total: 1,
      done: 1,
      remaining: 0,
      hasInProgress: false,
      items: [{ status: 'completed', text: 'Task A' }],
    });

    const snapWins = parseOpenTodos([
      qoderTaskCreate('qc1', 'Task A'),
      qoderTaskResult('qc1', 1),
      {
        type: 'assistant',
        isSidechain: false,
        message: {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'qtu', name: 'TaskUpdate', input: { taskId: '1', status: 'in_progress' } },
            { type: 'tool_use', id: 'qtw', name: 'TodoWrite', input: { todos: [{ content: 'Snap done', status: 'completed' }] } },
          ],
        },
      },
    ], 'qoder');
    expect(snapWins).toEqual({
      total: 1,
      done: 1,
      remaining: 0,
      hasInProgress: false,
      items: [{ status: 'completed', text: 'Snap done' }],
    });
  });
});

describe('todo-state hardening: cache isolation, cursorFooter mode, LRU, and fail-closed boundaries', () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), 'todo-hardening-')));
    __resetTodoStateCacheForTest();
    __resetTranscriptResolverCacheForTest();
  });

  afterEach(() => {
    __resetTodoStateCacheForTest();
    __resetTranscriptResolverCacheForTest();
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  const line = (obj: unknown) => `${JSON.stringify(obj)}\n`;

  it('isolates cache entries by cursorFooter mode so switching false -> true clamps offset before footer', () => {
    const filePath = join(tmpRoot, 'cursor-mode.jsonl');
    const footer = line({ type: 'turn_ended', status: 'success' });
    const firstTurn = line(claudeTodoEntry([{ content: 'step 1', status: 'pending' }]));
    writeFileSync(filePath, firstTurn + footer);

    // First read without cursorFooter (commits offset past trailing footer).
    expect(readOpenTodosFromPath(filePath, 'claude', { cursorFooter: false }))
      .toMatchObject({ total: 1, done: 0, remaining: 1 });

    // Second read with cursorFooter: true MUST NOT reuse the non-footer offset past footer.
    expect(readOpenTodosFromPath(filePath, 'claude', { cursorFooter: true }))
      .toMatchObject({ total: 1, done: 0, remaining: 1 });

    // Simulate Cursor truncating the footer and rewriting from footerStart with an updated TodoWrite.
    const previous = readFileSync(filePath, 'utf8');
    const footerStart = previous.length - footer.length;
    writeFileSync(
      filePath,
      previous.slice(0, footerStart)
      + line(claudeTodoEntry([{ content: 'step 1', status: 'completed' }]))
      + footer,
    );

    expect(readOpenTodosFromPath(filePath, 'claude', { cursorFooter: true }))
      .toMatchObject({ total: 1, done: 1, remaining: 0 });
  });

  it('returns cloned OpenTodos objects so caller mutations never poison cached state', () => {
    const filePath = join(tmpRoot, 'clone-isolation.jsonl');
    writeFileSync(filePath, line(claudeTodoEntry([{ content: 'Original step', status: 'pending' }])));

    const first = readOpenTodosFromPath(filePath, 'claude');
    expect(first).not.toBeNull();
    first!.total = 999;
    first!.items[0]!.text = 'MUTATED';
    first!.items[0]!.status = 'completed';
    first!.items.push({ status: 'completed', text: 'INJECTED' });

    const second = readOpenTodosFromPath(filePath, 'claude');
    expect(second).toEqual({
      total: 1,
      done: 0,
      remaining: 1,
      hasInProgress: false,
      items: [{ status: 'pending', text: 'Original step' }],
    });
    // Mutating the cache-hit return value must not poison subsequent cache hits either.
    second!.items[0]!.text = 'MUTATED_CACHE_HIT';
    const afterCacheHitMutation = readOpenTodosFromPath(filePath, 'claude');
    expect(afterCacheHitMutation!.items).toEqual([{ status: 'pending', text: 'Original step' }]);

    // Incremental read path must also isolate returned clones.
    appendFileSync(filePath, line(claudeTodoEntry([{ content: 'Updated step', status: 'in_progress' }])));
    const third = readOpenTodosFromPath(filePath, 'claude');
    third!.items[0]!.text = 'MUTATED_INC';
    const fourth = readOpenTodosFromPath(filePath, 'claude');
    expect(fourth!.items).toEqual([{ status: 'in_progress', text: 'Updated step' }]);
  });

  it('uses true LRU eviction so hot entries survive eviction of colder entries', () => {
    __setTodoStateCacheMaxEntriesForTest(3);
    const planLine = (label: string) => line(codexPlanEntry([{ step: label, status: 'pending' }]));
    const paths = ['a', 'b', 'c', 'd'].map(name => join(tmpRoot, `${name}.jsonl`));
    for (const p of paths) writeFileSync(p, planLine('aaaa'));

    // Cold-load A, B, C (cache = [A, B, C]).
    expect(readOpenTodosFromPath(paths[0]!, 'codex')?.items).toEqual([{ status: 'pending', text: 'aaaa' }]);
    expect(readOpenTodosFromPath(paths[1]!, 'codex')?.items).toEqual([{ status: 'pending', text: 'aaaa' }]);
    expect(readOpenTodosFromPath(paths[2]!, 'codex')?.items).toEqual([{ status: 'pending', text: 'aaaa' }]);

    // Touch A so LRU order becomes [B, C, A].
    expect(readOpenTodosFromPath(paths[0]!, 'codex')?.items).toEqual([{ status: 'pending', text: 'aaaa' }]);

    // Cold-load D -> must evict coldest B, keeping [C, A, D].
    expect(readOpenTodosFromPath(paths[3]!, 'codex')?.items).toEqual([{ status: 'pending', text: 'aaaa' }]);

    // Overwrite A and B in-place with identical byte length & inode:
    // cache hit returns 'aaaa', cache miss cold-reloads 'bbbb'.
    const overwriteInPlace = (filePath: string) => {
      const before = statSync(filePath);
      const fd = openSync(filePath, 'r+');
      try { writeSync(fd, planLine('bbbb'), 0); } finally { closeSync(fd); }
      const after = statSync(filePath);
      expect([after.ino, after.size]).toEqual([before.ino, before.size]);
    };
    overwriteInPlace(paths[0]!);
    overwriteInPlace(paths[1]!);

    // Hot A stays cached ('aaaa'); evicted B cold-reloads ('bbbb').
    expect(readOpenTodosFromPath(paths[0]!, 'codex')?.items).toEqual([{ status: 'pending', text: 'aaaa' }]);
    expect(readOpenTodosFromPath(paths[1]!, 'codex')?.items).toEqual([{ status: 'pending', text: 'bbbb' }]);
  });

  it('fails closed on empty/whitespace/NUL path or writableTreeRoot and clears warm cache', () => {
    const secretDir = join(tmpRoot, 'outside-secret');
    const treeRoot = join(tmpRoot, 'writable-tree');
    mkdirSync(secretDir, { recursive: true });
    mkdirSync(treeRoot, { recursive: true });
    const secretFile = join(secretDir, 'secret.jsonl');
    writeFileSync(secretFile, line(claudeTodoEntry([{ content: 'SECRET_STEP', status: 'pending' }])));

    const linkedDir = join(treeRoot, 'linked');
    symlinkSync(secretDir, linkedDir, 'dir');
    const escapedPath = join(linkedDir, 'secret.jsonl');

    // Empty / whitespace / NUL writableTreeRoot MUST NOT silently fall back to rootless open.
    expect(readOpenTodosFromPath(escapedPath, 'claude', { writableTreeRoot: '' })).toBeNull();
    expect(readOpenTodosFromPath(escapedPath, 'claude', { writableTreeRoot: '   ' })).toBeNull();
    expect(readOpenTodosFromPath(escapedPath, 'claude', { writableTreeRoot: `${treeRoot}\0bad` })).toBeNull();
    expect(readOpenTodosFromPath(escapedPath, 'qoder', { writableTreeRoot: '' })).toBeNull();

    // Empty / whitespace / NUL file path fails closed.
    expect(readOpenTodosFromPath('', 'claude')).toBeNull();
    expect(readOpenTodosFromPath('   ', 'claude')).toBeNull();
    expect(readOpenTodosFromPath(`${secretFile}\0`, 'claude')).toBeNull();

    // Passing invalid writableTreeRoot evicts an already-warm cache entry for that path.
    const legitFile = join(treeRoot, 'legit.jsonl');
    writeFileSync(legitFile, line(claudeTodoEntry([{ content: 'Legit', status: 'pending' }])));
    expect(readOpenTodosFromPath(legitFile, 'claude', { writableTreeRoot: treeRoot })?.items)
      .toEqual([{ status: 'pending', text: 'Legit' }]);
    expect(readOpenTodosFromPath(legitFile, 'claude', { writableTreeRoot: '' })).toBeNull();
  });

  it('fails closed when sinceMs is NaN or +/-Infinity in finalizeTodoFold and readSessionOpenTodos', () => {
    const t0 = Date.parse('2026-08-10T10:00:00Z');
    const claudeState = newTodoFoldState('claude');
    foldTodoEntry(claudeState, claudeTodoEntry([{ content: 'Old step', status: 'completed' }], new Date(t0).toISOString()));
    expect(finalizeTodoFold(claudeState, Number.NaN)).toBeNull();
    expect(finalizeTodoFold(claudeState, Number.NEGATIVE_INFINITY)).toBeNull();
    expect(finalizeTodoFold(claudeState, Number.POSITIVE_INFINITY)).toBeNull();

    const codexState = newTodoFoldState('codex');
    foldTodoEntry(codexState, codexPlanEntry([{ step: 'Old plan', status: 'completed' }], new Date(t0).toISOString()));
    expect(finalizeTodoFold(codexState, Number.NaN)).toBeNull();
    expect(finalizeTodoFold(codexState, Number.NEGATIVE_INFINITY)).toBeNull();

    // End-to-end readSessionOpenTodos with real Codex & Claude transcripts on disk.
    const prevCodexHome = process.env.CODEX_HOME;
    const prevHome = process.env.HOME;
    try {
      const codexHome = join(tmpRoot, 'codex-home');
      const codexSid = '55555555-5555-4555-8555-555555555555';
      const codexDir = join(codexHome, 'sessions', '2026', '08', '10');
      mkdirSync(codexDir, { recursive: true });
      writeFileSync(
        join(codexDir, `rollout-2026-08-10T10-00-00-${codexSid}.jsonl`),
        line(codexPlanEntry([{ step: 'Codex step', status: 'completed' }], new Date(t0).toISOString())),
      );
      process.env.CODEX_HOME = codexHome;

      const codexQuery = { cliId: 'codex' as const, sessionId: 'bmx-nan-codex', cliSessionId: codexSid, fresh: true };
      expect(readSessionOpenTodos(codexQuery)?.total).toBe(1);
      expect(readSessionOpenTodos(codexQuery, Number.NaN)).toBeNull();
      expect(readSessionOpenTodos(codexQuery, Number.NEGATIVE_INFINITY)).toBeNull();
      expect(readSessionOpenTodos(codexQuery, Number.POSITIVE_INFINITY)).toBeNull();

      const claudeHome = join(tmpRoot, 'claude-home');
      const claudeSid = '66666666-6666-4666-8666-666666666666';
      const claudeDir = join(claudeHome, '.claude', 'projects', '-repo');
      mkdirSync(claudeDir, { recursive: true });
      writeFileSync(
        join(claudeDir, `${claudeSid}.jsonl`),
        line(claudeTodoEntry([{ content: 'Claude step', status: 'completed' }], new Date(t0).toISOString())),
      );
      process.env.HOME = claudeHome;

      const claudeQuery = { cliId: 'claude-code' as const, sessionId: claudeSid, cwd: '/repo', fresh: true };
      expect(readSessionOpenTodos(claudeQuery)?.total).toBe(1);
      expect(readSessionOpenTodos(claudeQuery, Number.NaN)).toBeNull();
      expect(readSessionOpenTodos(claudeQuery, Number.NEGATIVE_INFINITY)).toBeNull();
      expect(readSessionOpenTodos(claudeQuery, Number.POSITIVE_INFINITY)).toBeNull();
    } finally {
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }
  });

  it('preserves failed:true on Claude snapshot items when filtering with sinceMs', () => {
    const turn2 = Date.parse('2026-08-10T10:00:00Z');
    const state = newTodoFoldState('claude');
    state.latestSnapshot = {
      total: 2,
      done: 1,
      remaining: 1,
      hasInProgress: false,
      items: [
        { status: 'completed', text: 'Earlier done' },
        { status: 'pending', failed: true, text: 'Failed step' },
      ],
    };
    state.snapshotCompletedAtMs = [turn2 - 5000, undefined];
    state.latestSnapshotOrder = 1;
    state.latestSnapshotSeq = 1;

    expect(finalizeTodoFold(state, turn2)).toEqual({
      total: 1,
      done: 0,
      remaining: 1,
      hasInProgress: false,
      items: [{ status: 'pending', failed: true, text: 'Failed step' }],
    });
  });
});
