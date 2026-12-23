import { appendFileSync, closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  parseOpenTodos,
  todoSnapshotFromEntry,
  readSessionOpenTodos,
  readOpenTodosFromPath,
  __resetTodoStateCacheForTest,
} from '../src/services/todo-state.js';
import { __resetTranscriptResolverCacheForTest } from '../src/services/transcript-resolver.js';

// ── Claude TodoWrite tool_use blocks ──────────────────────────────────────────
const claudeTodo = (statuses: string[]) => ({
  type: 'assistant',
  message: {
    role: 'assistant',
    content: [
      { type: 'tool_use', id: 't1', name: 'TodoWrite', input: { todos: statuses.map((status, i) => ({ content: `step ${i}`, status, activeForm: `doing ${i}` })) } },
    ],
  },
});

// ── Codex update_plan function_call ──────────────────────────────────────────
const codexPlan = (statuses: string[], asString = false) => {
  const args = { plan: statuses.map((status, i) => ({ step: `step ${i}`, status })) };
  return {
    type: 'response_item',
    payload: { type: 'function_call', name: 'update_plan', arguments: asString ? JSON.stringify(args) : args },
  };
};

describe('todoSnapshotFromEntry (Claude)', () => {
  it('summarizes a TodoWrite snapshot', () => {
    expect(todoSnapshotFromEntry(claudeTodo(['completed', 'in_progress', 'pending']), 'claude'))
      .toMatchObject({ total: 3, done: 1, remaining: 2, hasInProgress: true });
  });

  it('carries per-item text and status in order (TodoWrite content)', () => {
    // 悬浮浮层要的具体清单：每条 {status,text}，text 取 TodoWrite 的 content。
    expect(todoSnapshotFromEntry(claudeTodo(['completed', 'in_progress', 'pending']), 'claude')?.items)
      .toEqual([
        { status: 'completed', text: 'step 0' },
        { status: 'in_progress', text: 'step 1' },
        { status: 'pending', text: 'step 2' },
      ]);
  });

  it('ignores non-TodoWrite tool_use and non-assistant entries', () => {
    const bash = { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] } };
    expect(todoSnapshotFromEntry(bash, 'claude')).toBeNull();
    expect(todoSnapshotFromEntry({ type: 'user', message: { content: 'hi' } }, 'claude')).toBeNull();
  });

  it('drops unknown status values and returns null on an all-invalid/empty list', () => {
    expect(todoSnapshotFromEntry(claudeTodo(['done', 'blocked']), 'claude')).toBeNull();
    expect(todoSnapshotFromEntry(claudeTodo([]), 'claude')).toBeNull();
    // mixed valid + junk keeps only valid ones
    expect(todoSnapshotFromEntry(claudeTodo(['completed', 'nope']), 'claude'))
      .toMatchObject({ total: 1, done: 1, remaining: 0, hasInProgress: false });
  });
});

describe('todoSnapshotFromEntry (Codex)', () => {
  it('summarizes an update_plan snapshot (object args)', () => {
    expect(todoSnapshotFromEntry(codexPlan(['completed', 'completed', 'pending']), 'codex'))
      .toMatchObject({ total: 3, done: 2, remaining: 1, hasInProgress: false });
  });

  it('parses update_plan arguments delivered as a JSON string', () => {
    expect(todoSnapshotFromEntry(codexPlan(['in_progress', 'pending'], true), 'codex'))
      .toMatchObject({ total: 2, done: 0, remaining: 2, hasInProgress: true });
  });

  it('carries per-item text from the plan step', () => {
    expect(todoSnapshotFromEntry(codexPlan(['completed', 'pending']), 'codex')?.items)
      .toEqual([
        { status: 'completed', text: 'step 0' },
        { status: 'pending', text: 'step 1' },
      ]);
  });

  it('ignores other function calls and malformed args', () => {
    const other = { type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: '{}' } };
    expect(todoSnapshotFromEntry(other, 'codex')).toBeNull();
    const bad = { type: 'response_item', payload: { type: 'function_call', name: 'update_plan', arguments: '{not json' } };
    expect(todoSnapshotFromEntry(bad, 'codex')).toBeNull();
  });
});

describe('parseOpenTodos (last-write-wins)', () => {
  it('returns the last snapshot, reflecting progress over the session', () => {
    const entries = [
      claudeTodo(['pending', 'pending', 'pending']),
      claudeTodo(['completed', 'in_progress', 'pending']),
      claudeTodo(['completed', 'completed', 'completed']),
    ];
    expect(parseOpenTodos(entries, 'claude'))
      .toMatchObject({ total: 3, done: 3, remaining: 0, hasInProgress: false });
  });

  it('returns null when the transcript has no todo snapshot at all', () => {
    expect(parseOpenTodos([{ type: 'user', message: { content: 'hi' } }], 'claude')).toBeNull();
    expect(parseOpenTodos([], 'codex')).toBeNull();
  });
});

// ── Claude Code 内建 Task* 工具（本 botmux 环境）的增量重放 ────────────────────
// TaskCreate 无 taskId（分配的号在紧邻 tool_result 文本里），TaskUpdate 按 id 改状态。
const taskCreate = (useId: string, subject: string) => ({
  type: 'assistant',
  message: { role: 'assistant', content: [{ type: 'tool_use', id: useId, name: 'TaskCreate', input: { subject, description: 'x', activeForm: 'doing' } }] },
});
const createResult = (useId: string, taskNo: number) => ({
  type: 'user',
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: useId, content: `Task #${taskNo} created successfully: whatever` }] },
});
const taskUpdate = (taskId: string, status: string) => ({
  type: 'assistant',
  message: { role: 'assistant', content: [{ type: 'tool_use', id: `u-${taskId}-${status}`, name: 'TaskUpdate', input: { taskId, status } }] },
});

describe('parseOpenTodos (Claude Task* incremental replay)', () => {
  it('replays TaskCreate/TaskUpdate into the current task state', () => {
    const entries = [
      taskCreate('c1', 'A'), createResult('c1', 1),
      taskCreate('c2', 'B'), createResult('c2', 2),
      taskCreate('c3', 'C'), createResult('c3', 3),
      taskUpdate('1', 'completed'),
      taskUpdate('2', 'in_progress'),
      // 3 仍是创建时的默认 pending
    ];
    expect(parseOpenTodos(entries, 'claude'))
      .toMatchObject({ total: 3, done: 1, remaining: 2, hasInProgress: true });
  });

  it('carries each task subject as item text, in creation order', () => {
    const entries = [
      taskCreate('c1', 'A'), createResult('c1', 1),
      taskCreate('c2', 'B'), createResult('c2', 2),
      taskCreate('c3', 'C'), createResult('c3', 3),
      taskUpdate('1', 'completed'),
      taskUpdate('2', 'in_progress'),
    ];
    expect(parseOpenTodos(entries, 'claude')?.items)
      .toEqual([
        { status: 'completed', text: 'A' },
        { status: 'in_progress', text: 'B' },
        { status: 'pending', text: 'C' },
      ]);
  });

  it('honors the last status per task and drops deleted tasks', () => {
    const entries = [
      taskCreate('c1', 'A'), createResult('c1', 1),
      taskCreate('c2', 'B'), createResult('c2', 2),
      taskUpdate('1', 'in_progress'),
      taskUpdate('1', 'completed'), // 后写覆盖
      taskUpdate('2', 'deleted'),   // 移出清单
    ];
    expect(parseOpenTodos(entries, 'claude'))
      .toMatchObject({ total: 1, done: 1, remaining: 0, hasInProgress: false });
  });

  it('keeps a task in the list on a metadata-only update (no status field)', () => {
    const entries = [
      taskCreate('c1', 'A'), createResult('c1', 1),
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'u1', name: 'TaskUpdate', input: { taskId: '1', subject: 'renamed' } }] } },
    ];
    expect(parseOpenTodos(entries, 'claude'))
      .toMatchObject({ total: 1, done: 0, remaining: 1, hasInProgress: false });
  });

  it('uses whichever of TodoWrite and Task* was written last', () => {
    const entries = [
      taskCreate('c1', 'A'), createResult('c1', 1),
      claudeTodo(['completed', 'completed']),
    ];
    expect(parseOpenTodos(entries, 'claude'))
      .toMatchObject({ total: 2, done: 2, remaining: 0, hasInProgress: false });
    entries.push(taskCreate('c2', 'B') as any);
    // An unacknowledged create is not on the list yet.
    expect(parseOpenTodos(entries, 'claude')).toMatchObject({ total: 2, done: 2 });
    entries.push(createResult('c2', 2) as any);
    expect(parseOpenTodos(entries, 'claude')?.items.map(i => i.text)).toEqual(['A', 'B']);
    entries.push(claudeTodo(['pending']), taskUpdate('1', 'completed'));
    expect(parseOpenTodos(entries, 'claude')).toMatchObject({ total: 2, done: 1 });
    entries.push(taskUpdate('1', 'deleted'), taskUpdate('2', 'deleted'));
    // The newer source stays authoritative when emptied; the old plan does not return.
    expect(parseOpenTodos(entries, 'claude')).toBeNull();
    entries.push(claudeTodo(['pending']));
    expect(parseOpenTodos(entries, 'claude')).toMatchObject({ total: 1, done: 0 });
  });

  it('returns null when no Task* and no TodoWrite events exist', () => {
    expect(parseOpenTodos([{ type: 'user', message: { content: 'hi' } }], 'claude')).toBeNull();
  });
});

describe('readSessionOpenTodos (unsupported CLIs)', () => {
  it('returns null for CLIs without a todo dialect, without touching disk', () => {
    expect(readSessionOpenTodos({ cliId: 'opencode', sessionId: 's1', cwd: '/tmp' })).toBeNull();
    expect(readSessionOpenTodos({ cliId: 'unknown', sessionId: 's1', cwd: '/tmp' })).toBeNull();
    expect(readSessionOpenTodos({ cliId: undefined, sessionId: 's1', cwd: '/tmp' })).toBeNull();
  });
});

// traex rollout 与 codex 逐字节同构，dialect 应映射到 codex —— 曾因 resolver 返回
// kind:'traex' 而 todoKindForCli 归到 'codex'，二者不等被误判 null。这里锁住修复。
describe('todo dialect mapping (traex ≡ codex)', () => {
  it('parses a traex-format update_plan snapshot via the codex dialect', () => {
    expect(todoSnapshotFromEntry(codexPlan(['completed', 'in_progress']), 'codex'))
      .toMatchObject({ total: 2, done: 1, remaining: 1, hasInProgress: true });
  });
});

// ── 落盘 transcript：增量续读 / fail-closed / 文件替换 / fresh 贯穿 ───────────────
// 二轮审核阻塞②③ + ① fresh。全部走 codex 方言，原因有二：
//   1) fresh 只在「resolver 带 30s miss 负缓存」的路径上有意义。claude-code 分支每次
//      调用都现算（newerFile 直读盘），fresh 是 no-op——用它测 fresh 是假绿（删掉生产
//      代码里的 fresh 透传，claude 用例照样过）。codex 分支走
//      cachedTranscriptPathLookup(...,{retryMiss:q.fresh})，才真正锁住护栏。
//   2) codex home 由 CODEX_HOME 环境变量定向，fixture 全写进临时目录，绝不污染开发者
//      真实 ~/.codex 或 ~/.claude（上一版把 fixture 写进真实 ~/.claude/projects 且没删
//      projectKey 目录——已修正为环境定向 + 整体清理，杜绝 PR #792 同类的数据目录污染）。
// 增量游标 / fail-closed / 文件替换的机制与方言无关；Claude 的 Task* 增量重放由上面的
// 纯 parseOpenTodos 单测覆盖，这里不再落盘重复。
describe('readSessionOpenTodos (落盘 codex rollout：增量续读 / fail-closed / 文件替换 / fresh)', () => {
  let codexHome: string;
  let prevCodexHome: string | undefined;
  let sidCounter = 0;

  beforeAll(() => {
    prevCodexHome = process.env.CODEX_HOME;
    codexHome = mkdtempSync(join(tmpdir(), 'todo-codexhome-'));
    process.env.CODEX_HOME = codexHome;
  });
  afterAll(() => {
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    if (codexHome) rmSync(codexHome, { recursive: true, force: true });
  });
  afterEach(() => {
    __resetTodoStateCacheForTest();
    __resetTranscriptResolverCacheForTest();
  });

  const line = (entry: unknown) => `${JSON.stringify(entry)}\n`;

  // codex rollout 路径：<CODEX_HOME>/sessions/<Y>/<M>/<D>/rollout-<ts>-<sid>.jsonl。
  // 每个用例用唯一 sid，避免 resolver 正向缓存（路径命中永久 TTL）跨用例串味。
  function newSession(): { sessionId: string; cliSessionId: string; rolloutPath: string } {
    const cliSessionId = `sid-${process.pid}-${sidCounter++}`;
    const dir = join(codexHome, 'sessions', '2026', '08', '10');
    mkdirSync(dir, { recursive: true });
    const rolloutPath = join(dir, `rollout-2026-08-10T00-00-00-${cliSessionId}.jsonl`);
    return { sessionId: `bmx-${cliSessionId}`, cliSessionId, rolloutPath };
  }
  const read = (s: { sessionId: string; cliSessionId: string }, fresh?: boolean) =>
    readSessionOpenTodos({ cliId: 'codex', sessionId: s.sessionId, cliSessionId: s.cliSessionId, fresh });

  it.each(['codex', 'codex-app'] as const)('bounds %s plans to the active turn even on cached reads', cliId => {
    const s = newSession();
    const query = { cliId, sessionId: s.sessionId, cliSessionId: s.cliSessionId };
    const since = Date.parse('2026-08-10T10:00:00Z');
    writeFileSync(s.rolloutPath, line({ ...codexPlan(['completed']), timestamp: new Date(since - 1).toISOString() }));
    expect(readSessionOpenTodos(query)).toMatchObject({ done: 1 });
    expect(readSessionOpenTodos(query, since)).toBeNull();
    appendFileSync(s.rolloutPath, line({ ...codexPlan(['in_progress', 'pending']), timestamp: new Date(since).toISOString() }));
    expect(readSessionOpenTodos(query, since)).toMatchObject({ done: 0, total: 2 });
    expect(readSessionOpenTodos(query, since + 1)).toBeNull();
    appendFileSync(s.rolloutPath, line(codexPlan(['completed'])));
    expect(readSessionOpenTodos(query, since)).toBeNull();
    expect(readSessionOpenTodos(query)).toMatchObject({ done: 1 });
  });

  it('无 rollout 落盘时解析为 null，不抛异常', () => {
    const s = newSession();
    expect(read(s)).toBeNull();
  });

  it('增量续读：追加新 update_plan 快照后反映最新状态（只 fold 新行）', () => {
    const s = newSession();
    writeFileSync(s.rolloutPath, line(codexPlan(['pending', 'pending', 'pending'])));
    expect(read(s)).toMatchObject({ total: 3, done: 0, remaining: 3, hasInProgress: false });

    // 追加更新过的快照——增量路径只 fold 新行、给出最新末态（last-write-wins）。
    appendFileSync(s.rolloutPath, line(codexPlan(['completed', 'completed', 'in_progress'])));
    expect(read(s)).toMatchObject({ total: 3, done: 2, remaining: 1, hasInProgress: true });
  });

  it('size 未变则直接返缓存（无新行，稳定同值）', () => {
    const s = newSession();
    writeFileSync(s.rolloutPath, line(codexPlan(['completed', 'pending'])));
    const first = read(s);
    const second = read(s);
    expect(second).toEqual(first);
    expect(second).toMatchObject({ total: 2, done: 1, remaining: 1 });
  });

  it('文件被整体替换（内容变短，size<offset）→ 冷读重解析，不返旧值', () => {
    const s = newSession();
    writeFileSync(s.rolloutPath, line(codexPlan(['completed', 'completed', 'completed'])));
    expect(read(s)).toMatchObject({ total: 3, done: 3, remaining: 0 });

    // 更短的新内容整体覆盖（size 变小 < 上次 offset）——必须冷读出新的单项状态。
    writeFileSync(s.rolloutPath, line(codexPlan(['pending'])));
    expect(read(s)).toMatchObject({ total: 1, done: 0, remaining: 1, hasInProgress: false });
  });

  it('>32MiB transcript → fail-closed 返 null，绝不返旧 cache（含增量路径）', () => {
    const s = newSession();
    // 先建正常小文件并读出有效值，占住 cache（offset 前沿）。
    writeFileSync(s.rolloutPath, line(codexPlan(['completed', 'pending'])));
    expect(read(s)).toMatchObject({ total: 2, done: 1 });

    // 同 inode 原地追加撑到 >32MiB：既走「size≥offset 的增量分支」，护栏又必须拦下。
    // 这正是上一版漏掉的路径（旧护栏只挡冷读）——现在选路前一刀切，返 null。
    appendFileSync(s.rolloutPath, Buffer.alloc(33 * 1024 * 1024, 0x20));
    expect(read(s)).toBeNull();
  });

  it('会话数超过旧上限（512）时，未变化的 transcript 不会在每次全量扫描里被冷读', () => {
    // /api/sessions 每次按顺序扫一遍全部会话。缓存条目若少于会话数，按插入序淘汰会让
    // 每一轮都把下一轮要用的条目先挤掉，每次请求都退化成全量冷读（线上 1200 个会话时
    // 一次请求阻塞主线程约 7s）。用「同 inode、同长度原地改写」区分命中与冷读：命中按
    // 「size 未变即返缓存」给出原值，冷读才会读到改写后的内容。
    const planWith = (text: string) => line({
      type: 'response_item',
      payload: { type: 'function_call', name: 'update_plan', arguments: { plan: [{ step: text, status: 'pending' }] } },
    });
    const sessions = Array.from({ length: 600 }, () => newSession());
    for (const s of sessions) writeFileSync(s.rolloutPath, planWith('aaaa'));
    for (let round = 0; round < 2; round++) {
      for (const s of sessions) expect(read(s)?.items).toEqual([{ status: 'pending', text: 'aaaa' }]);
    }
    const first = sessions[0]!;
    const before = statSync(first.rolloutPath);
    const fd = openSync(first.rolloutPath, 'r+');
    try { writeSync(fd, planWith('bbbb'), 0); } finally { closeSync(fd); }
    const after = statSync(first.rolloutPath);
    expect([after.ino, after.size]).toEqual([before.ino, before.size]);
    expect(read(first)?.items).toEqual([{ status: 'pending', text: 'aaaa' }]);
  });

  it('fresh 贯穿：resolver miss 负缓存后，fresh=true 当场解析成功（non-fresh=null）', () => {
    // codex 分支带 30s miss 负缓存。先非 fresh 读一次（rollout 尚未落盘）种下负缓存，
    // 再落盘：不带 fresh 仍吃负缓存返 null；带 fresh 绕过负缓存当场解析成功。
    const s = newSession();
    expect(read(s)).toBeNull();               // 种下 miss 负缓存
    writeFileSync(s.rolloutPath, line(codexPlan(['completed', 'in_progress'])));
    expect(read(s)).toBeNull();               // 非 fresh：仍吃 30s 负缓存
    expect(read(s, true))                      // fresh：绕过负缓存，当场命中
      .toMatchObject({ total: 2, done: 1, remaining: 1, hasInProgress: true });
  });
});

// ── Cursor footer truncate-rewrite 与增量 TODO 缓存前沿 ──────────────────────
// Cursor 每轮在 EOF 追加 role-less 的 {"type":"turn_ended",...} footer，
// 下一轮先截掉该 footer、从它的旧字节起点重写新记录（见
// src/services/cursor-transcript.ts 头部契约与 scanCursorWindow）。
// TODO 增量缓存若像纯 append-only 一样把 offset 提交到 footer 之后，
// 重写后旧 offset 会落在新 TodoWrite 行中间，该行被当坏行跳过，
// 卡片永久停在旧快照。cursorFooter 选项把提交前沿钳到 trailing footer 起点。
describe('readSessionOpenTodos (Claude 按轮去掉早先完成的步骤)', () => {
  let root: string;
  const previous = process.env.HOME;
  const turn2 = Date.parse('2026-08-10T10:00:00Z');
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'todo-claude-turn-'));
    process.env.HOME = root;
    __resetTodoStateCacheForTest();
    __resetTranscriptResolverCacheForTest();
    mkdirSync(join(root, '.claude', 'projects', '-repo'), { recursive: true });
  });
  afterEach(() => {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
    rmSync(root, { recursive: true, force: true });
  });
  const session = { cliId: 'claude-code' as const, sessionId: '01234567-89ab-4def-8123-456789abcdef', cwd: '/repo' };
  const file = () => join(root, '.claude', 'projects', '-repo', `${session.sessionId}.jsonl`);
  const append = (offsetMs: number | undefined, ...entries: object[]) => appendFileSync(file(), entries.map(entry =>
    `${JSON.stringify({ ...entry, ...(offsetMs === undefined ? {} : { timestamp: new Date(turn2 + offsetMs).toISOString() }) })}\n`).join(''));
  const texts = (since?: number) => readSessionOpenTodos(session, since)?.items.map(i => `${i.text}:${i.status}`);
  const todos = (...items: Array<[string, string]>) => ({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id: 't', name: 'TodoWrite', input: { todos: items.map(([content, status]) => ({ content, status })) } }] },
  });

  it('counts only this turn: 4 finished before + 1 of 3 now reads 1/3, not 5/7', () => {
    for (let i = 1; i <= 7; i++) append(i <= 4 ? -9_000 : 1_000, taskCreate(`c${i}`, `S${i}`), createResult(`c${i}`, i));
    for (let i = 1; i <= 4; i++) append(-1, taskUpdate(String(i), 'completed'));
    append(0, taskUpdate('5', 'completed'));
    expect(readSessionOpenTodos(session)).toMatchObject({ total: 7, done: 5 });
    expect(readSessionOpenTodos(session, turn2)).toMatchObject({ total: 3, done: 1, remaining: 2 });
    // Same cached file, no new bytes: each caller still gets its own view.
    expect(readSessionOpenTodos(session)).toMatchObject({ total: 7, done: 5 });
    // A repeated or metadata-only update does not move an old completion into this turn.
    append(2_000, taskUpdate('1', 'completed'));
    expect(readSessionOpenTodos(session, turn2)).toMatchObject({ total: 3, done: 1 });
    // Reopened and finished again in this turn, so it counts again.
    append(3_000, taskUpdate('1', 'in_progress'), taskUpdate('1', 'completed'));
    expect(readSessionOpenTodos(session, turn2)).toMatchObject({ total: 4, done: 2 });
  });

  it('keeps unfinished and untimestamped steps, and returns null when nothing is left', () => {
    append(-9_000, taskCreate('c1', 'done early'), createResult('c1', 1), taskCreate('c2', 'left over'), createResult('c2', 2));
    append(-1, taskUpdate('1', 'completed'), taskUpdate('2', 'in_progress'));
    expect(texts(turn2)).toEqual(['left over:in_progress']);
    append(undefined, taskCreate('c3', 'no clock'), createResult('c3', 3), taskUpdate('3', 'completed'));
    expect(texts(turn2)).toEqual(['left over:in_progress', 'no clock:completed']);
    append(-1, taskUpdate('2', 'completed'), taskUpdate('3', 'deleted'));
    expect(readSessionOpenTodos(session, turn2)).toBeNull();
    expect(readSessionOpenTodos(session)).toMatchObject({ total: 2, done: 2 });
  });

  it('tracks completion across full TodoWrite rewrites, including repeated names', () => {
    append(-9_000, todos(['build', 'completed'], ['test', 'pending'], ['test', 'pending']));
    append(-1, todos(['build', 'completed'], ['test', 'completed'], ['test', 'pending']));
    append(1_000, todos(['build', 'completed'], ['test', 'completed'], ['test', 'completed'], ['ship', 'in_progress']));
    expect(texts(turn2)).toEqual(['test:completed', 'ship:in_progress']);
    expect(readSessionOpenTodos(session, turn2)).toMatchObject({ total: 2, done: 1, hasInProgress: true });
    expect(readSessionOpenTodos(session)).toMatchObject({ total: 4, done: 3 });
  });

  const interrupted = { type: 'user', interruptedMessageId: 'msg_1',
    message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } };

  it('leaves the unfinished steps of a stopped turn out of later turns, but not out of its own', () => {
    append(-9_000, taskCreate('c1', 'S1'), createResult('c1', 1), taskCreate('c2', 'S2'), createResult('c2', 2), taskCreate('c3', 'S3'), createResult('c3', 3));
    append(-8_000, taskUpdate('1', 'completed'), taskUpdate('2', 'in_progress'));
    append(-5_000, interrupted);
    expect(texts(turn2 - 9_500)).toEqual(['S1:completed', 'S2:in_progress', 'S3:pending']);
    expect(texts(turn2)).toBeUndefined();
    append(1_000, taskCreate('c4', 'N1'), createResult('c4', 4));
    expect(texts(turn2)).toEqual(['N1:pending']);
    expect(texts()).toHaveLength(4);
    // Deleting a leftover is housekeeping; working on one picks the stopped plan up again.
    append(2_000, taskUpdate('3', 'deleted'));
    expect(texts(turn2)).toEqual(['N1:pending']);
    append(3_000, taskUpdate('2', 'in_progress'));
    expect(texts(turn2)).toEqual(['S2:in_progress', 'N1:pending']);
  });

  it('brings back every step of the stopped plan once one of them is worked on', () => {
    append(-9_000, taskCreate('c1', 'S1'), createResult('c1', 1), taskCreate('c2', 'S2'), createResult('c2', 2));
    append(-5_000, interrupted);
    append(1_000, taskUpdate('1', 'in_progress'));
    expect(texts(turn2)).toEqual(['S1:in_progress', 'S2:pending']);
  });

  it('treats a stopped TodoWrite plan the same until it is written again', () => {
    append(-9_000, todos(['build', 'completed'], ['test', 'in_progress']));
    append(-5_000, interrupted);
    expect(texts(turn2 - 9_500)).toEqual(['build:completed', 'test:in_progress']);
    expect(texts(turn2)).toBeUndefined();
    append(1_000, todos(['build', 'completed'], ['test', 'in_progress']));
    expect(texts(turn2)).toEqual(['test:in_progress']);
  });

  it('drops a deleted leftover step from both views', () => {
    append(-9_000, taskCreate('c1', 'old'), createResult('c1', 1), taskCreate('c2', 'kept'), createResult('c2', 2));
    append(1_000, taskUpdate('1', 'deleted'));
    expect(texts()).toEqual(['kept:pending']);
    expect(texts(turn2)).toEqual(['kept:pending']);
  });

  it('keeps a TaskUpdate completion from the prior turn when a later TodoWrite rewrites it completed', () => {
    // A 先由 Task* 在本轮边界之前完成，之后 TodoWrite 整表重写又把 A 写成 completed；
    // 完成时刻必须从 Task* 状态补回，不能被记成后一份快照的时间而算进本轮。
    append(-9_000, taskCreate('c1', 'A'), createResult('c1', 1));
    append(-8_000, todos(['A', 'pending']));
    append(-7_000, taskUpdate('1', 'completed'));
    append(1_000, todos(['A', 'completed'], ['B', 'pending']));
    expect(texts(turn2)).toEqual(['B:pending']);
    // 不带边界的整会话视图仍保留 A 的完成。
    expect(texts()).toEqual(['A:completed', 'B:pending']);
  });

  it('ignores TaskUpdate for unknown ids so they cannot switch source away from a valid TodoWrite', () => {
    append(-9_000, todos(['A', 'in_progress']));
    append(-8_000, taskUpdate('999', 'deleted'));
    expect(texts(turn2)).toEqual(['A:in_progress']);
    append(-7_000, taskUpdate('998', 'in_progress'));
    // 未知 ID 的更新不得新建空文本项，也不得让 Task* 来源以空清单覆盖有效快照。
    expect(texts()).toEqual(['A:in_progress']);
    expect(texts(turn2)).toEqual(['A:in_progress']);
  });

  it('does not reuse an old Task completion after a later TodoWrite reopens the same step', () => {
    // A 先由 TaskUpdate 完成（-8s），随后 TodoWrite 在边界前把它重开为 in_progress（-7s），
    // 本轮边界后的快照再次把它写成 completed（+1s）。这次完成属于本轮，不能沿用旧 Task 时刻。
    append(-9_000, taskCreate('c1', 'A'), createResult('c1', 1));
    append(-8_000, taskUpdate('1', 'completed'));
    append(-7_000, todos(['A', 'in_progress']));
    append(1_000, todos(['A', 'completed']));
    expect(texts(turn2)).toEqual(['A:completed']);
  });

  it('matches Task subject to cleaned TodoWrite text when falling back to Task completion time', () => {
    // Task* 保存原始 subject（多空格），快照文本经 trim/折叠空白；跨来源回退必须用同一清洗键。
    append(-9_000, taskCreate('c1', '  build   project  '), createResult('c1', 1));
    append(-8_000, taskUpdate('1', 'completed'));
    append(1_000, todos(['  build   project  ', 'completed'], ['B', 'pending']));
    expect(texts(turn2)).toEqual(['B:pending']);
  });

  it('matches Task subject to truncated TodoWrite text for names over 120 chars', () => {
    const long = 'x'.repeat(130);
    append(-9_000, taskCreate('c1', long), createResult('c1', 1));
    append(-8_000, taskUpdate('1', 'completed'));
    append(1_000, todos([long, 'completed'], ['B', 'pending']));
    expect(texts(turn2)).toEqual(['B:pending']);
  });

  it('uses the new Task completion time when a snapshot reopened the step before re-completion', () => {
    // Task 完成(-8s) -> TodoWrite 重开 in_progress(-7s) -> 本轮内 TaskUpdate 再完成(+1s，最后事件，
    // Task* 来源胜出)。此时不得沿用 -8s 的旧完成时刻把它过滤掉。
    append(-9_000, taskCreate('c1', 'A'), createResult('c1', 1));
    append(-8_000, taskUpdate('1', 'completed'));
    append(-7_000, todos(['A', 'in_progress']));
    append(1_000, taskUpdate('1', 'completed'));
    expect(texts(turn2)).toEqual(['A:completed']);
  });

  it('treats a renamed re-completion as fresh even when the reopen was recorded under the old name', () => {
    // A 完成 -> 快照以旧名 A 重开 -> 本轮 TaskUpdate 完成并把 subject 改成 B。
    // 重开记录挂在旧名，归属判定必须同时查旧名，不能只查新名 B 而沿用旧完成时刻。
    append(-9_000, taskCreate('c1', 'A'), createResult('c1', 1));
    append(-8_000, taskUpdate('1', 'completed'));
    append(-7_000, todos(['A', 'in_progress']));
    append(1_000, {
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'u-rename', name: 'TaskUpdate',
        input: { taskId: '1', status: 'completed', subject: 'B' } }] },
    });
    expect(texts(turn2)).toEqual(['B:completed']);
  });

  it('invalidates an old Task completion via fold order when the reopen snapshot has no timestamp', () => {
    // 无时间戳的重开快照仍在折叠顺序上晚于旧完成；之后本轮带时间戳的 completed 快照应取本轮时刻。
    append(-9_000, taskCreate('c1', 'A'), createResult('c1', 1));
    append(-8_000, taskUpdate('1', 'completed'));
    append(undefined, todos(['A', 'in_progress']));
    append(1_000, todos(['A', 'completed']));
    expect(texts(turn2)).toEqual(['A:completed']);
  });

  it('does not borrow another task time when long subjects collide after truncation', () => {
    // 两个不同 taskId 的超长 subject 前 119 字相同，截断后是同一个展示键；
    // 本轮只有 B 完成，不能用 FIFO 取到旧任务 A 的完成时刻把 B 过滤。
    const common = 'z'.repeat(119);
    const sA = `${common}Aq`;
    const sB = `${common}Bq`;
    const displayKey = `${common}…`;
    append(-9_000, taskCreate('cA', sA), createResult('cA', 1));
    append(-8_000, taskCreate('cB', sB), createResult('cB', 2));
    append(-7_000, taskUpdate('1', 'completed'));
    append(1_000, taskUpdate('2', 'completed'));
    append(1_100, todos([sB, 'completed']));
    expect(texts(turn2)).toEqual([`${displayKey}:completed`]);
  });

  it('honors block order inside one entry when a TaskUpdate completes before a TodoWrite reopens', () => {
    // 同一 assistant entry 内块序 [TaskUpdate(A completed), TodoWrite(A in_progress)]：
    // 后一块是重开，应作废旧完成；本轮之后再 completed 的快照保留 A。
    append(-9_000, taskCreate('c1', 'A'), createResult('c1', 1));
    append(-8_000, taskUpdate('1', 'completed'));
    append(-7_000, {
      type: 'assistant',
      message: { role: 'assistant', content: [
        { type: 'tool_use', id: 'u-mix', name: 'TaskUpdate', input: { taskId: '1', status: 'completed' } },
        { type: 'tool_use', id: 'tw-mix', name: 'TodoWrite', input: { todos: [{ content: 'A', status: 'in_progress' }] } },
      ] },
    });
    append(1_000, todos(['A', 'completed']));
    expect(texts(turn2)).toEqual(['A:completed']);
  });

  it('does not borrow the only old Task time when a new snapshot item truncates to the same key', () => {
    // 只有旧任务 A（超长）完成；本轮快照新增的是另一个全文不同、截断键相同的 B。
    // 快照侧保留全文身份后不应把 A 的时刻借给 B。
    const common = 'q'.repeat(119);
    const sA = `${common}Aa`;
    const sB = `${common}Bb`;
    const displayKey = `${common}…`;
    append(-9_000, taskCreate('cA', sA), createResult('cA', 1));
    append(-8_000, taskUpdate('1', 'completed'));
    append(1_000, todos([sB, 'completed']));
    expect(texts(turn2)).toEqual([`${displayKey}:completed`]);
  });

  it('uses block order for source LWW when one entry has TodoWrite then TaskUpdate', () => {
    // 同一 entry [TodoWrite(A in_progress) block0, TaskUpdate(A completed) block1]：
    // 最后块是完成，块级顺序决胜应让 Task* 来源胜出。
    append(-9_000, taskCreate('c1', 'A'), createResult('c1', 1));
    append(1_000, {
      type: 'assistant',
      message: { role: 'assistant', content: [
        { type: 'tool_use', id: 'tw0', name: 'TodoWrite', input: { todos: [{ content: 'A', status: 'in_progress' }] } },
        { type: 'tool_use', id: 'tu1', name: 'TaskUpdate', input: { taskId: '1', status: 'completed' } },
      ] },
    });
    expect(texts(turn2)).toEqual(['A:completed']);
  });

  it('inherits completion across rewrites by full text, not truncated display key', () => {
    // 上一轮长文本 A completed，本轮写入截断后同键但全文不同的 B completed：
    // earlier 链按全文继承，不能把 A 的旧时刻给 B。
    const common = 'z'.repeat(119);
    const sA = `${common}Aa`;
    const sB = `${common}Bb`;
    const displayKey = `${common}…`;
    append(-9_000, todos([sA, 'completed']));
    append(1_000, todos([sB, 'completed']));
    expect(texts(turn2)).toEqual([`${displayKey}:completed`]);
  });

  it('folds multiple TodoWrite blocks within one entry in block order', () => {
    // 同一 entry [TodoWrite(A in_progress), TodoWrite(A completed)]：
    // 前一块的重开必须生效，后一块完成取本条时间，不能只折最后一块而借旧 Task 时刻。
    append(-9_000, taskCreate('c1', 'A'), createResult('c1', 1));
    append(-8_000, taskUpdate('1', 'completed'));
    append(1_000, {
      type: 'assistant',
      message: { role: 'assistant', content: [
        { type: 'tool_use', id: 'tw-a', name: 'TodoWrite', input: { todos: [{ content: 'A', status: 'in_progress' }] } },
        { type: 'tool_use', id: 'tw-b', name: 'TodoWrite', input: { todos: [{ content: 'A', status: 'completed' }] } },
      ] },
    });
    expect(texts(turn2)).toEqual(['A:completed']);
  });

  it('folds one entry strictly in block order so a later reopen cannot refresh an earlier TaskUpdate', () => {
    // 同 entry 三块：[TaskUpdate A completed(重复), TodoWrite(A in_progress,B pending), TaskUpdate B in_progress]。
    // 单遍顺序折叠下，block0 看不到 block1 的未来重开，A 沿用旧完成时刻被过滤，最终仅 B 进行中。
    append(-9_000, taskCreate('cA', 'A'), createResult('cA', 1));
    append(-8_000, taskCreate('cB', 'B'), createResult('cB', 2));
    append(-7_000, taskUpdate('1', 'completed'));
    append(1_000, {
      type: 'assistant',
      message: { role: 'assistant', content: [
        { type: 'tool_use', id: 'b0', name: 'TaskUpdate', input: { taskId: '1', status: 'completed' } },
        { type: 'tool_use', id: 'b1', name: 'TodoWrite', input: { todos: [{ content: 'A', status: 'in_progress' }, { content: 'B', status: 'pending' }] } },
        { type: 'tool_use', id: 'b2', name: 'TaskUpdate', input: { taskId: '2', status: 'in_progress' } },
      ] },
    });
    expect(texts(turn2)).toEqual(['B:in_progress']);
  });

  it('breaks the earlier snapshot completion chain when a Task reopens between rewrites', () => {
    // TodoWrite 已完成 A -> TaskUpdate 把 A 重开为 in_progress -> 本轮 TodoWrite 再次 completed。
    // 重开发生在上一快照之后，earlier 链不得继承重开前的旧完成时刻。
    append(-10_000, taskCreate('c1', 'A'), createResult('c1', 1));
    append(-9_000, todos(['A', 'completed']));
    append(-7_000, taskUpdate('1', 'in_progress'));
    append(1_000, todos(['A', 'completed']));
    expect(texts(turn2)).toEqual(['A:completed']);
  });

  // CLI 发请求时会把历史消息原样再写一行：无时间戳、先后不定，不是新的工具调用。
  const copy = (entry: { message: unknown }) => ({ type: 'api-request-blob', hash: 'h', sessionId: session.sessionId, message: entry.message });

  it('request copy written before the original does not lose the completion time', () => {
    append(-9_000, taskCreate('c1', 'old'), createResult('c1', 1));
    for (const status of ['in_progress', 'completed']) {
      append(undefined, copy(taskUpdate('1', status)));
      append(-8_000, taskUpdate('1', status));
    }
    append(1_000, taskCreate('c2', 'new'), createResult('c2', 2));
    expect(texts(turn2)).toEqual(['new:pending']);
  });

  it('request copy written after the original does not reopen a finished step', () => {
    append(-9_000, taskCreate('c1', 'old'), createResult('c1', 1));
    append(-8_000, taskUpdate('1', 'in_progress'), taskUpdate('1', 'completed'));
    append(undefined, copy(taskUpdate('1', 'in_progress')));
    expect(texts()).toEqual(['old:completed']);
    append(undefined, copy(taskUpdate('1', 'completed')));
    append(1_000, taskCreate('c2', 'new'), createResult('c2', 2));
    expect(texts(turn2)).toEqual(['new:pending']);
  });

  it('request copy repeating only the completion keeps the original time', () => {
    append(-9_000, taskCreate('c1', 'old'), createResult('c1', 1));
    append(-8_000, taskUpdate('1', 'in_progress'), taskUpdate('1', 'completed'));
    append(undefined, copy(taskUpdate('1', 'completed')));
    append(1_000, taskCreate('c2', 'new'), createResult('c2', 2));
    expect(texts(turn2)).toEqual(['new:pending']);
  });

  it('request copies do not carry steps finished for the last question into the next one', () => {
    for (let i = 1; i <= 3; i++) append(-9_000, taskCreate(`c${i}`, `old${i}`), createResult(`c${i}`, i));
    append(undefined, copy(taskUpdate('1', 'completed')));
    append(-8_000, taskUpdate('1', 'completed'), taskUpdate('2', 'in_progress'), taskUpdate('2', 'completed'));
    append(undefined, copy(taskUpdate('2', 'in_progress')), copy(taskUpdate('2', 'completed')));
    append(-7_000, taskUpdate('3', 'completed'));
    append(undefined, copy(taskUpdate('3', 'completed')));
    for (let i = 4; i <= 7; i++) append(1_000, taskCreate(`c${i}`, `new${i}`), createResult(`c${i}`, i), taskUpdate(String(i), 'completed'));
    expect(readSessionOpenTodos(session, turn2)).toMatchObject({ total: 4, done: 4 });
    expect(texts(turn2)).toEqual([4, 5, 6, 7].map(i => `new${i}:completed`));
  });

  it('shows only the second job after the first one ticked 2 steps and waited for a reply', () => {
    const first = [taskCreate('c1', 'A1'), createResult('c1', 1), taskCreate('c2', 'A2'), createResult('c2', 2),
      taskUpdate('1', 'in_progress'), taskUpdate('1', 'completed'), taskUpdate('2', 'in_progress'), taskUpdate('2', 'completed')];
    append(-9_000, ...first);
    expect(texts(turn2 - 9_500)).toEqual(['A1:completed', 'A2:completed']);
    // 等人回复期间没有新行；第二件的第一次请求把整段历史又写了一遍，走增量续读。
    append(undefined, ...first.map(copy));
    expect(texts(turn2)).toBeUndefined();
    append(1_000, taskCreate('c3', 'B1'), createResult('c3', 3), taskCreate('c4', 'B2'), createResult('c4', 4), taskUpdate('3', 'in_progress'));
    expect(texts(turn2)).toEqual(['B1:in_progress', 'B2:pending']);
  });

  it('request copies neither bring back a deleted step nor roll a TodoWrite list back', () => {
    const create = [taskCreate('c1', 'gone'), createResult('c1', 1)];
    append(-9_000, ...create, taskCreate('c2', 'kept'), createResult('c2', 2), taskUpdate('1', 'deleted'));
    append(undefined, ...create.map(copy));
    expect(texts()).toEqual(['kept:pending']);
    append(1_000, todos(['build', 'in_progress']), todos(['build', 'completed']));
    append(undefined, copy(todos(['build', 'in_progress'])));
    expect(texts(turn2)).toEqual(['build:completed']);
  });
});

describe('readOpenTodosFromPath (Cursor turn_ended footer 回写)', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'todo-cursor-footer-'));
    __resetTodoStateCacheForTest();
  });
  afterEach(() => {
    __resetTodoStateCacheForTest();
    rmSync(dir, { recursive: true, force: true });
  });

  const cursorTodoLine = (statuses: string[]) => `${JSON.stringify({
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [
        {
          type: 'tool_use',
          id: 'cursor_todo_1',
          name: 'TodoWrite',
          input: { todos: statuses.map((status, i) => ({ content: `cursor step ${i}`, status })) },
        },
      ],
    },
  })}\n`;
  const footerLine = () => `${JSON.stringify({ type: 'turn_ended', status: 'success' })}\n`;

  function expectFooterRunRewrite(name: string, trailingRun: string): void {
    const path = join(dir, `${name}.jsonl`);
    const firstTurn = cursorTodoLine(['pending', 'pending', 'pending']);
    writeFileSync(path, firstTurn + trailingRun);
    expect(readOpenTodosFromPath(path, 'claude', { cursorFooter: true }))
      .toMatchObject({ total: 3, done: 0, remaining: 3 });

    // scanCursorWindow treats this whole trailing run as mutable. Rewrite from
    // its FIRST byte, not from the last footer/blank line.
    writeFileSync(path, firstTurn + cursorTodoLine(['completed', 'completed', 'completed']) + footerLine());
    expect(readOpenTodosFromPath(path, 'claude', { cursorFooter: true }))
      .toMatchObject({ total: 3, done: 3, remaining: 0 });
  }

  it('两轮 footer truncate-rewrite 后增量缓存读到最新 TODO（不越过 footer 提交 offset）', () => {
    const path = join(dir, 'cursor-chat.jsonl');

    // 第一轮：3 步全 pending 的 TODO 快照 + 末尾 footer，冷读建立缓存。
    writeFileSync(path, cursorTodoLine(['pending', 'pending', 'pending']) + footerLine());
    const first = readOpenTodosFromPath(path, 'claude', { cursorFooter: true });
    expect(first).toMatchObject({ total: 3, done: 0, remaining: 3 });

    // 模拟 Cursor 下一轮：截掉末尾 footer，从 footer 旧起点写入全完成的
    // 新 TODO 快照与新 footer（前缀（含旧 TODO 行）保持不变）。
    const previous = readFileSync(path, 'utf8');
    const footer = footerLine();
    const footerStart = previous.length - footer.length; // 夹具全 ASCII，字符长==字节长
    writeFileSync(
      path,
      previous.slice(0, footerStart) + cursorTodoLine(['completed', 'completed', 'completed']) + footerLine(),
    );

    // 增量续读（缓存命中增量分支）必须得到新快照，而不是卡在 0/3。
    const incremental = readOpenTodosFromPath(path, 'claude', { cursorFooter: true });
    expect(incremental).toMatchObject({ total: 3, done: 3, remaining: 0, hasInProgress: false });

    // 清缓存冷读同一文件，结果一致（对照）。
    __resetTodoStateCacheForTest();
    const cold = readOpenTodosFromPath(path, 'claude', { cursorFooter: true });
    expect(cold).toMatchObject({ total: 3, done: 3, remaining: 0 });
  });

  it('连续两个 trailing footer 时从整段 run 的起点提交前沿', () => {
    expectFooterRunRewrite('double-footer', footerLine() + footerLine());
  });

  it('trailing footer 后的空行不打断 footer run', () => {
    expectFooterRunRewrite('footer-blank', footerLine() + '\n');
  });

  it('非 Cursor 调用方不传 cursorFooter 时保持 append-only 前沿语义', () => {
    const path = join(dir, 'plain.jsonl');
    writeFileSync(path, cursorTodoLine(['pending']) + footerLine());
    const first = readOpenTodosFromPath(path, 'claude');
    expect(first).toMatchObject({ total: 1, done: 0 });
    // 追加新快照（纯 append）后增量读到最新。
    appendFileSync(path, cursorTodoLine(['completed']));
    const second = readOpenTodosFromPath(path, 'claude');
    expect(second).toMatchObject({ total: 1, done: 1 });
  });
});
