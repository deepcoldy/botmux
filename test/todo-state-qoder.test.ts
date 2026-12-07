import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { DaemonSession } from '../src/core/types.js';
import { composeRowFromActive } from '../src/core/dashboard-rows.js';
import { readSessionTaskProgress, __resetTaskProgressCacheForTest } from '../src/services/session-task-progress.js';
import { qoderProjectSlug } from '../src/services/qoder-usage.js';
import {
  __resetTodoStateCacheForTest,
  parseOpenTodos,
  readOpenTodosFromPath,
  readSessionOpenTodos,
  todoKindForCli,
  todoSnapshotFromEntry,
} from '../src/services/todo-state.js';
import { __resetTranscriptResolverCacheForTest } from '../src/services/transcript-resolver.js';

const line = (entry: unknown) => `${JSON.stringify(entry)}\n`;

const qoderTodoWrite = (
  todos: Array<Record<string, unknown>>,
  opts: { name?: string; asString?: boolean; isSidechain?: boolean } = {},
) => ({
  type: 'assistant',
  isSidechain: opts.isSidechain ?? false,
  message: {
    role: 'assistant',
    content: [
      {
        type: 'tool_use',
        id: 'fc_todo_1',
        name: opts.name ?? 'TodoWrite',
        input: opts.asString ? JSON.stringify({ todos }) : { todos },
      },
    ],
  },
});

const qoderPlanTool = (
  items: Array<Record<string, unknown>>,
  opts: { name?: string; field?: 'plan' | 'entries' | 'steps'; asString?: boolean } = {},
) => {
  const field = opts.field ?? 'plan';
  const payload = { [field]: items };
  return {
    type: 'assistant',
    isSidechain: false,
    message: {
      role: 'assistant',
      content: [
        {
          type: 'tool_use',
          id: 'fc_plan_1',
          name: opts.name ?? 'update_plan',
          input: opts.asString ? JSON.stringify(payload) : payload,
        },
      ],
    },
  };
};

const qoderTaskCreate = (id: string, subject: string, activeForm = 'Working', isSidechain = false) => ({
  type: 'assistant',
  isSidechain,
  message: {
    role: 'assistant',
    content: [
      {
        type: 'tool_use',
        id,
        name: 'TaskCreate',
        input: { subject, description: 'details', activeForm },
      },
    ],
  },
});

const qoderTaskCreateResult = (
  toolUseId: string,
  taskNo: number,
  opts: { text?: string; includeStructured?: boolean; isSidechain?: boolean } = {},
) => ({
  type: 'user',
  isSidechain: opts.isSidechain ?? false,
  message: {
    role: 'user',
    content: [
      {
        type: 'tool_result',
        tool_use_id: toolUseId,
        content: opts.text ?? `Task #${taskNo} created successfully: step ${taskNo}`,
      },
    ],
  },
  ...(opts.includeStructured ? { toolUseResult: { task: { id: String(taskNo) } } } : {}),
});

const qoderTaskUpdate = (
  taskId: string,
  input: Record<string, unknown>,
  isSidechain = false,
) => ({
  type: 'assistant',
  isSidechain,
  message: {
    role: 'assistant',
    content: [
      {
        type: 'tool_use',
        id: `fc_upd_${taskId}`,
        name: 'TaskUpdate',
        input: { taskId, ...input },
      },
    ],
  },
});

describe('todoKindForCli (Qoder)', () => {
  it('maps qodercli to the qoder todo dialect', () => {
    expect(todoKindForCli('qodercli')).toBe('qoder');
  });
});

describe('todoSnapshotFromEntry & parseOpenTodos (Qoder dialect)', () => {
  it('parses TodoWrite and todo_write tool_use snapshots with content/subject/activeForm fallbacks', () => {
    const snap = todoSnapshotFromEntry(
      qoderTodoWrite([
        { content: 'Inspect config', status: 'completed', activeForm: 'Inspecting config' },
        { subject: 'Patch parser', status: 'in_progress', activeForm: 'Patching parser' },
        { content: '', activeForm: 'Running verification', status: 'pending' },
      ]),
      'qoder',
    );
    expect(snap).toEqual({
      total: 3,
      done: 1,
      remaining: 2,
      hasInProgress: true,
      items: [
        { status: 'completed', text: 'Inspect config' },
        { status: 'in_progress', text: 'Patch parser' },
        { status: 'pending', text: 'Running verification' },
      ],
    });

    const snakeSnap = todoSnapshotFromEntry(
      qoderTodoWrite([{ content: 'Ship fix', status: 'completed' }], { name: 'todo_write', asString: true }),
      'qoder',
    );
    expect(snakeSnap).toEqual({
      total: 1,
      done: 1,
      remaining: 0,
      hasInProgress: false,
      items: [{ status: 'completed', text: 'Ship fix' }],
    });
  });

  it('normalizes pending, in_progress, completed, cancelled/canceled and drops unknown statuses', () => {
    const snap = todoSnapshotFromEntry(
      qoderTodoWrite([
        { content: 'Step 1', status: ' COMPLETED ' },
        { content: 'Step 2', status: 'cancelled' },
        { content: 'Step 3', status: 'Canceled' },
        { content: 'Step 4', status: 'In_Progress' },
        { content: 'Step 5', status: 'pending' },
        { content: 'Ignored', status: 'blocked_unknown' },
      ]),
      'qoder',
    );
    expect(snap).toEqual({
      total: 5,
      done: 3,
      remaining: 2,
      hasInProgress: true,
      items: [
        { status: 'completed', text: 'Step 1' },
        { status: 'completed', text: 'Step 2' },
        { status: 'completed', text: 'Step 3' },
        { status: 'in_progress', text: 'Step 4' },
        { status: 'pending', text: 'Step 5' },
      ],
    });

    // All-completed + cancelled yields 0 remaining open todos (matching Claude/Codex contract)
    const allDone = todoSnapshotFromEntry(
      qoderTodoWrite([
        { content: 'Step 1', status: 'completed' },
        { content: 'Step 2', status: 'cancelled' },
      ]),
      'qoder',
    );
    expect(allDone).toEqual({
      total: 2,
      done: 2,
      remaining: 0,
      hasInProgress: false,
      items: [
        { status: 'completed', text: 'Step 1' },
        { status: 'completed', text: 'Step 2' },
      ],
    });

    // Empty or all-invalid list returns null
    expect(todoSnapshotFromEntry(qoderTodoWrite([]), 'qoder')).toBeNull();
    expect(todoSnapshotFromEntry(qoderTodoWrite([{ content: 'x', status: 'bogus' }]), 'qoder')).toBeNull();
  });

  it('parses plan/update_plan tool calls and persisted ACP plan records', () => {
    expect(
      todoSnapshotFromEntry(
        qoderPlanTool(
          [
            { step: 'Read source', status: 'completed' },
            { step: 'Write test', status: 'in_progress' },
          ],
          { name: 'update_plan', field: 'plan', asString: true },
        ),
        'qoder',
      ),
    ).toEqual({
      total: 2,
      done: 1,
      remaining: 1,
      hasInProgress: true,
      items: [
        { status: 'completed', text: 'Read source' },
        { status: 'in_progress', text: 'Write test' },
      ],
    });

    expect(
      todoSnapshotFromEntry(
        {
          sessionUpdate: 'plan',
          entries: [
            { content: 'Analyze bug', priority: 'high', status: 'completed' },
            { content: 'Apply fix', priority: 'medium', status: 'pending' },
          ],
        },
        'qoder',
      ),
    ).toEqual({
      total: 2,
      done: 1,
      remaining: 1,
      hasInProgress: false,
      items: [
        { status: 'completed', text: 'Analyze bug' },
        { status: 'pending', text: 'Apply fix' },
      ],
    });

    expect(
      todoSnapshotFromEntry(
        {
          type: 'session_update',
          update: {
            sessionUpdate: 'plan',
            entries: [{ content: 'Verify build', status: 'completed' }],
          },
        },
        'qoder',
      ),
    ).toEqual({
      total: 1,
      done: 1,
      remaining: 0,
      hasInProgress: false,
      items: [{ status: 'completed', text: 'Verify build' }],
    });
  });

  it('uses last-write-wins across multi-turn TodoWrite and plan updates', () => {
    const entries = [
      qoderTodoWrite([
        { content: 'Step 1', status: 'pending' },
        { content: 'Step 2', status: 'pending' },
      ]),
      {
        sessionUpdate: 'plan',
        entries: [
          { content: 'Step 1', status: 'completed' },
          { content: 'Step 2', status: 'in_progress' },
        ],
      },
      qoderTodoWrite([
        { content: 'Step 1', status: 'completed' },
        { content: 'Step 2', status: 'completed' },
      ]),
    ];
    expect(parseOpenTodos(entries, 'qoder')).toEqual({
      total: 2,
      done: 2,
      remaining: 0,
      hasInProgress: false,
      items: [
        { status: 'completed', text: 'Step 1' },
        { status: 'completed', text: 'Step 2' },
      ],
    });
  });

  it('replays Qoder TaskCreate/TaskUpdate events including structured toolUseResult fallback, cancelled, and deleted', () => {
    const entries = [
      qoderTaskCreate('fc_c1', 'Audit parser'),
      qoderTaskCreateResult('fc_c1', 1),
      qoderTaskCreate('fc_c2', 'Add tests'),
      qoderTaskCreateResult('fc_c2', 2, { text: 'Created successfully', includeStructured: true }),
      qoderTaskCreate('fc_c3', 'Obsolete task'),
      qoderTaskCreateResult('fc_c3', 3),
      qoderTaskCreate('fc_c4', 'Cancelled task'),
      qoderTaskCreateResult('fc_c4', 4),
      qoderTaskUpdate('1', { status: 'completed' }),
      qoderTaskUpdate('2', { status: 'in_progress', description: 'extra detail' }),
      qoderTaskUpdate('3', { status: 'deleted' }),
      qoderTaskUpdate('4', { status: 'cancelled' }),
    ];

    expect(parseOpenTodos(entries, 'qoder')).toEqual({
      total: 3,
      done: 2,
      remaining: 1,
      hasInProgress: true,
      items: [
        { status: 'completed', text: 'Audit parser' },
        { status: 'in_progress', text: 'Add tests' },
        { status: 'completed', text: 'Cancelled task' },
      ],
    });
  });

  it('lets whichever happened later win when both TodoWrite and TaskCreate/TaskUpdate appear', () => {
    const todoLater = [
      qoderTaskCreate('fc_1', 'Old task'),
      qoderTaskCreateResult('fc_1', 1),
      qoderTodoWrite([{ content: 'New snapshot', status: 'completed' }]),
    ];
    expect(parseOpenTodos(todoLater, 'qoder')).toMatchObject({
      total: 1,
      done: 1,
      remaining: 0,
      items: [{ status: 'completed', text: 'New snapshot' }],
    });

    const taskLater = [
      qoderTodoWrite([{ content: 'Old snapshot', status: 'pending' }]),
      qoderTaskCreate('fc_2', 'Fresh task'),
      qoderTaskCreateResult('fc_2', 1),
      qoderTaskUpdate('1', { status: 'in_progress' }),
    ];
    expect(parseOpenTodos(taskLater, 'qoder')).toMatchObject({
      total: 1,
      done: 0,
      remaining: 1,
      hasInProgress: true,
      items: [{ status: 'in_progress', text: 'Fresh task' }],
    });
  });

  it('does not revive an older snapshot when the newer Task stream ends empty (all tasks deleted)', () => {
    // R2 P2（review 6228539335）：删除最后一个 Task 后，较新的任务流末态为空；
    // 双来源 last-write-wins 必须采用较新来源的 null，不能回退到更早的 TodoWrite 快照。
    const deletedLastTask = [
      qoderTodoWrite([{ content: 'old snapshot', status: 'pending' }]),
      qoderTaskCreate('fc_1', 'new task'),
      qoderTaskCreateResult('fc_1', 1),
      qoderTaskUpdate('1', { status: 'deleted' }),
    ];
    expect(parseOpenTodos(deletedLastTask, 'qoder')).toBeNull();

    const allDeletedWithoutSnapshot = [
      qoderTaskCreate('fc_1', 'only task'),
      qoderTaskCreateResult('fc_1', 1),
      qoderTaskUpdate('1', { status: 'deleted' }),
    ];
    expect(parseOpenTodos(allDeletedWithoutSnapshot, 'qoder')).toBeNull();
  });

  it('ignores non-todo tool calls and sidechain records', () => {
    const entries = [
      { type: 'runtime-config', model: 'fast', reasoningEffort: 'medium' },
      { type: 'user', message: { role: 'user', content: 'Build the feature' } },
      {
        type: 'assistant',
        isSidechain: false,
        message: {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'fc_bash', name: 'Bash', input: { command: 'ls' } },
            { type: 'tool_use', id: 'fc_goal', name: 'CreateGoal', input: { objective: 'test' } },
          ],
        },
      },
      qoderTodoWrite([{ content: 'Subagent todo', status: 'pending' }], { isSidechain: true }),
      qoderTaskCreate('fc_side', 'Subagent task', 'Working', true),
      qoderTaskCreateResult('fc_side', 99, { isSidechain: true }),
    ];
    expect(parseOpenTodos(entries, 'qoder')).toBeNull();
  });
});

describe('readSessionOpenTodos & readOpenTodosFromPath (on-disk Qoder JSONL)', () => {
  let tmpRoot: string;
  let qoderConfigDir: string;
  let workspaceDir: string;
  let prevQoderConfigDir: string | undefined;
  let sidCounter = 0;

  beforeAll(() => {
    prevQoderConfigDir = process.env.QODER_CONFIG_DIR;
    tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), 'todo-qoder-')));
    qoderConfigDir = join(tmpRoot, 'qoder-config');
    workspaceDir = join(tmpRoot, 'workspace');
    mkdirSync(join(qoderConfigDir, 'projects'), { recursive: true });
    mkdirSync(workspaceDir, { recursive: true });
    process.env.QODER_CONFIG_DIR = qoderConfigDir;
  });

  afterAll(() => {
    if (prevQoderConfigDir === undefined) delete process.env.QODER_CONFIG_DIR;
    else process.env.QODER_CONFIG_DIR = prevQoderConfigDir;
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  afterEach(() => {
    __resetTodoStateCacheForTest();
    __resetTranscriptResolverCacheForTest();
    __resetTaskProgressCacheForTest();
  });

  function newQoderSession(): { sessionId: string; cliSessionId: string; jsonlPath: string; projectDir: string } {
    const cliSessionId = `qoder-sid-${process.pid}-${sidCounter++}`;
    const slug = qoderProjectSlug(workspaceDir);
    const projectDir = join(qoderConfigDir, 'projects', slug);
    mkdirSync(projectDir, { recursive: true });
    const jsonlPath = join(projectDir, `${cliSessionId}.jsonl`);
    return { sessionId: `bmx-${cliSessionId}`, cliSessionId, jsonlPath, projectDir };
  }

  const read = (s: { sessionId: string; cliSessionId: string }, fresh?: boolean) =>
    readSessionOpenTodos({
      cliId: 'qodercli',
      sessionId: s.sessionId,
      cliSessionId: s.cliSessionId,
      cwd: workspaceDir,
      fresh,
    });

  it('returns null when the Qoder JSONL transcript does not exist yet, then resolves on fresh=true', () => {
    const s = newQoderSession();
    expect(read(s)).toBeNull();

    writeFileSync(
      s.jsonlPath,
      line(qoderTodoWrite([{ content: 'Step 1', status: 'in_progress' }])),
    );
    expect(read(s, true)).toMatchObject({ total: 1, done: 0, remaining: 1, hasInProgress: true });
  });

  it('reads incrementally across multi-turn appends and cold-reloads on truncation', () => {
    const s = newQoderSession();
    writeFileSync(
      s.jsonlPath,
      line({ type: 'runtime-config', model: 'auto' })
      + line(qoderTodoWrite([
        { content: 'Step 1', status: 'pending' },
        { content: 'Step 2', status: 'pending' },
      ])),
    );
    expect(read(s)).toMatchObject({ total: 2, done: 0, remaining: 2, hasInProgress: false });

    // Append updated snapshot -> incremental read folds only new lines
    appendFileSync(
      s.jsonlPath,
      line(qoderTodoWrite([
        { content: 'Step 1', status: 'completed' },
        { content: 'Step 2', status: 'in_progress' },
      ])),
    );
    expect(read(s)).toMatchObject({ total: 2, done: 1, remaining: 1, hasInProgress: true });

    // Unchanged size returns cached snapshot
    expect(read(s)).toMatchObject({ total: 2, done: 1, remaining: 1, hasInProgress: true });

    // Truncated rewrite -> cold reload
    writeFileSync(s.jsonlPath, line(qoderTodoWrite([{ content: 'Reset', status: 'completed' }])));
    expect(read(s)).toMatchObject({
      total: 1,
      done: 1,
      remaining: 0,
      hasInProgress: false,
      items: [{ status: 'completed', text: 'Reset' }],
    });
  });

  it('tolerates corrupt JSONL lines and incomplete trailing partial lines until flushed', () => {
    const s = newQoderSession();
    const partial = JSON.stringify(
      qoderTodoWrite([
        { content: 'Step 1', status: 'completed' },
        { content: 'Step 2', status: 'completed' },
      ]),
    );
    const splitAt = Math.floor(partial.length / 2);

    writeFileSync(
      s.jsonlPath,
      '{"corrupt":\n'
      + line(qoderTodoWrite([
        { content: 'Step 1', status: 'in_progress' },
        { content: 'Step 2', status: 'pending' },
      ]))
      + 'not-json-at-all\n'
      + partial.slice(0, splitAt),
    );
    expect(read(s)).toMatchObject({ total: 2, done: 0, remaining: 2, hasInProgress: true });

    // Complete the trailing partial line + newline -> incremental read picks it up
    appendFileSync(s.jsonlPath, `${partial.slice(splitAt)}\n`);
    expect(read(s)).toMatchObject({ total: 2, done: 2, remaining: 0, hasInProgress: false });
  });

  it('rejects symlinked JSONL leaves, symlinked ancestors, and >32MiB transcripts fail-closed', () => {
    const s = newQoderSession();
    const externalTarget = join(tmpRoot, 'external-target.jsonl');
    writeFileSync(externalTarget, line(qoderTodoWrite([{ content: 'Leaked', status: 'pending' }])));

    // First cache a real regular file, then replace with a symlink -> must fail closed & clear cache
    writeFileSync(s.jsonlPath, line(qoderTodoWrite([{ content: 'Legit', status: 'pending' }])));
    expect(read(s)).toMatchObject({ total: 1, done: 0, remaining: 1 });

    unlinkSync(s.jsonlPath);
    symlinkSync(externalTarget, s.jsonlPath);
    expect(read(s)).toBeNull();
    expect(readOpenTodosFromPath(s.jsonlPath, 'qoder')).toBeNull();

    // Symlinked directory under a writableTreeRoot fails closed
    const writableRoot = join(tmpRoot, 'writable-root');
    const realInside = join(tmpRoot, 'outside-real');
    mkdirSync(writableRoot, { recursive: true });
    mkdirSync(realInside, { recursive: true });
    const outsideFile = join(realInside, 'sess.jsonl');
    writeFileSync(outsideFile, line(qoderTodoWrite([{ content: 'Escaped', status: 'pending' }])));
    symlinkSync(realInside, join(writableRoot, 'linked-sub'));
    expect(
      readOpenTodosFromPath(join(writableRoot, 'linked-sub', 'sess.jsonl'), 'qoder', { writableTreeRoot: writableRoot }),
    ).toBeNull();

    // Oversized (>32MiB) file fails closed even after previously caching a valid small snapshot
    const big = newQoderSession();
    writeFileSync(big.jsonlPath, line(qoderTodoWrite([{ content: 'Small', status: 'in_progress' }])));
    expect(read(big)).toMatchObject({ total: 1, done: 0, remaining: 1, hasInProgress: true });

    appendFileSync(big.jsonlPath, Buffer.alloc(33 * 1024 * 1024, 0x20));
    expect(read(big)).toBeNull();
  });

  it('surfaces openTodos in composeRowFromActive and readSessionTaskProgress for qodercli sessions', () => {
    const s = newQoderSession();
    writeFileSync(
      s.jsonlPath,
      line(qoderTaskCreate('fc_1', 'Plan change'))
      + line(qoderTaskCreateResult('fc_1', 1))
      + line(qoderTaskCreate('fc_2', 'Implement parser'))
      + line(qoderTaskCreateResult('fc_2', 2))
      + line(qoderTaskCreate('fc_3', 'Run tests'))
      + line(qoderTaskCreateResult('fc_3', 3))
      + line(qoderTaskUpdate('1', { status: 'completed' }))
      + line(qoderTaskUpdate('2', { status: 'in_progress' })),
    );

    const ds = {
      session: {
        sessionId: s.sessionId,
        cliSessionId: s.cliSessionId,
        cliId: 'qodercli',
        chatId: 'oc_qoder_chat',
        rootMessageId: 'om_qoder_root',
        title: 'Qoder task',
        status: 'active',
        createdAt: new Date(1000).toISOString(),
        workingDir: workspaceDir,
      },
      worker: null,
      workerPort: null,
      workerToken: null,
      larkAppId: 'cli_qoder_app',
      chatId: 'oc_qoder_chat',
      chatType: 'group',
      scope: 'thread',
      spawnedAt: 1000,
      cliVersion: 'qodercli-test',
      lastMessageAt: 1000,
      hasHistory: true,
      workingDir: workspaceDir,
    } as DaemonSession;

    const row = composeRowFromActive(ds);
    expect(row.openTodos).toEqual({
      total: 3,
      done: 1,
      remaining: 2,
      hasInProgress: true,
      items: [
        { status: 'completed', text: 'Plan change' },
        { status: 'in_progress', text: 'Implement parser' },
        { status: 'pending', text: 'Run tests' },
      ],
    });

    const progress = readSessionTaskProgress({
      sessionId: s.sessionId,
      cliId: 'qodercli',
      cliSessionId: s.cliSessionId,
      cwd: workspaceDir,
    });
    expect(progress.todos).toEqual(row.openTodos);
    expect(progress.children).toEqual([]);
  });
});
