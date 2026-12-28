import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const execFileCalls: { file: string; args: string[]; opts: { env?: NodeJS.ProcessEnv } | undefined }[] = [];
let execFileStdout = '';
let execFileError: Error | null = null;

vi.mock('node:child_process', () => {
  const actual = require('node:child_process') as typeof import('node:child_process');
  return {
    ...actual,
    execFile: (
      file: string,
      args: string[],
      opts: { env?: NodeJS.ProcessEnv } | undefined,
      cb: (err: Error | null, result?: { stdout: string; stderr: string }) => void,
    ) => {
      execFileCalls.push({ file, args, opts });
      if (execFileError) cb(execFileError);
      else cb(null, { stdout: execFileStdout, stderr: '' });
    },
  };
});

import {
  createOpenCodeAdapter,
  detectOpenCodeSubmit,
  findOpenCodeOpeningSession,
  isOpenCodeInitialPromptComplete,
  isOpenCodeSessionBusy,
  isValidOpenCodeModelArg,
  latestOpenCodeSessionForBotmuxSession,
  listOpenCodeResumableSessions,
  parseModelList,
  snapPartBaseline,
} from '../src/adapters/cli/opencode.js';
import { createMiMoCodeAdapter } from '../src/adapters/cli/mimocode.js';
import { opencodeDbPath } from '../src/services/opencode-paths.js';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from '../src/services/sqlite-compat.js';
import type { PtyHandle } from '../src/adapters/cli/types.js';

const OPENCODE_BIN = '/usr/local/bin/opencode';
const MIMO_BIN = '/usr/local/bin/mimo';
const HOME_SCREEN = [
  '   ┃  Ask anything…',
  '   ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀',
].join('\n');

let tmpRoot: string;
let savedXdgDataHome: string | undefined;
let savedTimeScale: string | undefined;
let idSeq = 0;

function openV1Db(dbPath = opencodeDbPath()): DatabaseSyncLike {
  mkdirSync(join(dbPath, '..'), { recursive: true });
  const db = openDatabaseSyncOrThrow(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS session (
      id TEXT PRIMARY KEY,
      parent_id TEXT,
      directory TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      time_archived INTEGER
    );
    CREATE TABLE IF NOT EXISTS message (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      time_created INTEGER NOT NULL,
      data TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS part (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      time_created INTEGER NOT NULL,
      data TEXT NOT NULL
    );
  `);
  return db;
}

function openV2Db(dbPath = opencodeDbPath()): DatabaseSyncLike {
  mkdirSync(join(dbPath, '..'), { recursive: true });
  const db = openDatabaseSyncOrThrow(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_v2 (
      id TEXT PRIMARY KEY,
      parent_id TEXT,
      directory TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      time_archived INTEGER
    );
    CREATE TABLE IF NOT EXISTS session_message (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      type TEXT NOT NULL,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      data TEXT NOT NULL
    );
  `);
  return db;
}

function seedV1Session(
  db: DatabaseSyncLike,
  opts: { id: string; directory?: string; title?: string; timeCreated?: number; timeUpdated?: number; parentId?: string | null; timeArchived?: number | null },
): void {
  const ts = opts.timeUpdated ?? opts.timeCreated ?? 1000;
  db.prepare(
    'INSERT INTO session (id, parent_id, directory, title, time_created, time_updated, time_archived) VALUES (?,?,?,?,?,?,?)',
  ).run(opts.id, opts.parentId ?? null, opts.directory ?? tmpRoot, opts.title ?? 'seeded', opts.timeCreated ?? ts, ts, opts.timeArchived ?? null);
}

function seedV1UserPart(db: DatabaseSyncLike, sessionId: string, text: string, timeCreated: number): void {
  const mid = `msg_${++idSeq}`;
  db.prepare('INSERT INTO message (id, session_id, time_created, data) VALUES (?,?,?,?)')
    .run(mid, sessionId, timeCreated, JSON.stringify({ role: 'user' }));
  db.prepare('INSERT INTO part (id, message_id, session_id, time_created, data) VALUES (?,?,?,?,?)')
    .run(`prt_${++idSeq}`, mid, sessionId, timeCreated, JSON.stringify({ type: 'text', text }));
}

function seedV2Session(
  db: DatabaseSyncLike,
  opts: { id: string; directory?: string; title?: string; timeCreated?: number; timeUpdated?: number; parentId?: string | null; timeArchived?: number | null },
): void {
  const ts = opts.timeUpdated ?? opts.timeCreated ?? 1000;
  db.prepare(
    'INSERT INTO session_v2 (id, parent_id, directory, title, time_created, time_updated, time_archived) VALUES (?,?,?,?,?,?,?)',
  ).run(opts.id, opts.parentId ?? null, opts.directory ?? tmpRoot, opts.title ?? 'seeded', opts.timeCreated ?? ts, ts, opts.timeArchived ?? null);
}

function seedV2Message(
  db: DatabaseSyncLike,
  sessionId: string,
  type: string,
  timeCreated: number,
  rawData: string,
  timeUpdated = timeCreated,
): void {
  db.prepare(
    'INSERT INTO session_message (id, session_id, type, time_created, time_updated, data) VALUES (?,?,?,?,?,?)',
  ).run(`msg_${++idSeq}`, sessionId, type, timeCreated, timeUpdated, rawData);
}

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'oc-hardening-'));
  savedXdgDataHome = process.env.XDG_DATA_HOME;
  savedTimeScale = process.env.BOTMUX_TIME_SCALE;
  process.env.XDG_DATA_HOME = tmpRoot;
  process.env.BOTMUX_TIME_SCALE = '0.02';
  execFileCalls.length = 0;
  execFileStdout = '';
  execFileError = null;
});

afterEach(() => {
  if (savedXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = savedXdgDataHome;
  if (savedTimeScale === undefined) delete process.env.BOTMUX_TIME_SCALE;
  else process.env.BOTMUX_TIME_SCALE = savedTimeScale;
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe('CLI model argument and parseModelList hardening', () => {
  it('validates model args against flag injection, whitespace, and control chars', () => {
    expect(isValidOpenCodeModelArg('anthropic/claude-sonnet-4')).toBe(true);
    expect(isValidOpenCodeModelArg('openrouter/anthropic/claude-sonnet-4:free')).toBe(true);
    expect(isValidOpenCodeModelArg('custom-single-model')).toBe(true);

    for (const bad of ['', '-', '--auto', '-s', '--model=foo', 'a b', 'a\tb', 'a\nb', 'a\rb', 'a\0b', 'a\u001bb', 'a\u007fb', 'a\u0085b']) {
      expect(isValidOpenCodeModelArg(bad), `expected reject for ${JSON.stringify(bad)}`).toBe(false);
    }
  });

  it('rejects malicious --model values fail-closed in buildArgs while preserving valid models', () => {
    const opencode = createOpenCodeAdapter(OPENCODE_BIN);
    const mimo = createMiMoCodeAdapter(MIMO_BIN);

    expect(opencode.buildArgs({ sessionId: 's1', resume: false, model: '  anthropic/claude-sonnet-4  ' }))
      .toEqual(['--model', 'anthropic/claude-sonnet-4']);
    expect(opencode.buildArgs({ sessionId: 's1', resume: false, model: 'custom-model' }))
      .toEqual(['--model', 'custom-model']);
    expect(opencode.buildArgs({ sessionId: 's1', resume: false, model: '   ' })).toEqual([]);
    expect(mimo.buildArgs({ sessionId: 's1', resume: false, model: 'xiaomi/mimo-v2.5' }))
      .toEqual(['--trust', '--model', 'xiaomi/mimo-v2.5']);

    for (const badModel of [
      '--auto',
      '-s',
      '  --session  ',
      'provider/model --auto',
      'provider/model\n--auto',
      'provider/model\n',
      '\nprovider/model',
      'provider/model\0extra',
      '\u001b[31mprovider/model\u001b[0m',
      'provider/model\u007f',
      'provider/model\u009b',
    ]) {
      expect(() => opencode.buildArgs({ sessionId: 's1', resume: false, model: badModel })).toThrow(RangeError);
      expect(() => mimo.buildArgs({ sessionId: 's1', resume: false, model: badModel })).toThrow(RangeError);
    }
  });

  it('strips 7-bit/8-bit CSI & OSC sequences and rejects leading hyphens or control characters in parseModelList', () => {
    const stdout = [
      '\u001b]0;Window Title\u0007anthropic/claude-sonnet-4',
      '\u001b]8;;https://example.test\u001b\\openai/gpt-5\u001b]8;;\u001b\\ — window 1M',
      '\u009d0;8bit-osc\u009c\u009b32mgoogle/gemini-2.5-pro\u009b0m',
      '\u001b]0;hidden/model\u0007',
      '\u001b]0;unterminated/model',
      '--flag/injected',
      '\u001b[31m-s/injected\u001b[0m',
      'provider/null\u0000byte',
      'provider/bel\u0007char',
      'provider/del\u007fchar',
      'provider/c1\u0085char',
      'provider/cr\rchar',
      'anthropic/claude-sonnet-4',
    ].join('\n');

    expect(parseModelList(stdout)).toEqual([
      'anthropic/claude-sonnet-4',
      'openai/gpt-5',
      'google/gemini-2.5-pro',
    ]);
  });
});

describe('SQLite session_id validation and exact <session_id> lookup', () => {
  it('blocks empty/whitespace sessionId wildcards and prefix/substring hijacking in V1 and V2', () => {
    const v1 = openV1Db();
    seedV1Session(v1, { id: 'ses_ten', timeUpdated: 2000 });
    seedV1Session(v1, { id: 'ses_one', timeUpdated: 1000 });
    seedV1UserPart(v1, 'ses_ten', '<session_id>sess_10</session_id>\n\nhi', 2000);
    // Bare substring without <session_id> wrapper must not match.
    seedV1UserPart(v1, 'ses_ten', 'plain mention of sess_1 in chat body', 2100);
    seedV1UserPart(v1, 'ses_one', '<session_id>sess_1</session_id>\n\nown', 1000);
    v1.close();

    expect(latestOpenCodeSessionForBotmuxSession('', 'v1')).toBeUndefined();
    expect(latestOpenCodeSessionForBotmuxSession('   ', 'v1')).toBeUndefined();
    expect(latestOpenCodeSessionForBotmuxSession('sess_1', 'v1')).toBe('ses_one');
    expect(latestOpenCodeSessionForBotmuxSession('sess_10', 'v1')).toBe('ses_ten');
    expect(latestOpenCodeSessionForBotmuxSession('sess_', 'v1')).toBeUndefined();

    const v2Path = join(tmpRoot, 'v2-lookup.db');
    const v2 = openV2Db(v2Path);
    seedV2Session(v2, { id: 'ses_v2ten', timeUpdated: 3000 });
    seedV2Session(v2, { id: 'ses_v2one', timeUpdated: 1500 });
    // Marker inside a non-text JSON property must not hijack lookup.
    seedV2Message(v2, 'ses_v2ten', 'user', 3200, JSON.stringify({
      text: '<session_id>sess_10</session_id>\n\nhi',
      metadata: '<session_id>sess_1</session_id>',
    }));
    seedV2Message(v2, 'ses_v2one', 'user', 1500, JSON.stringify({
      text: '<session_id>sess_1</session_id>\n\nown',
    }));
    v2.close();

    expect(latestOpenCodeSessionForBotmuxSession('', 'v2', v2Path)).toBeUndefined();
    expect(latestOpenCodeSessionForBotmuxSession('   ', 'v2', v2Path)).toBeUndefined();
    expect(latestOpenCodeSessionForBotmuxSession('sess_1', 'v2', v2Path)).toBe('ses_v2one');
    expect(latestOpenCodeSessionForBotmuxSession('sess_10', 'v2', v2Path)).toBe('ses_v2ten');
  });

  it('filters forged DB session_ids across lookup, resume command, buildArgs, and submit detection', async () => {
    const db = openV1Db();
    const forgedIds = [
      'ses_evil; rm -rf /',
      'ses_$(whoami)',
      'ses_has space',
      '--injected-flag',
    ];
    let ts = 1000;
    for (const badId of forgedIds) {
      seedV1Session(db, { id: badId, timeUpdated: ++ts });
      seedV1UserPart(db, badId, '<session_id>bot-forged</session_id>\n\npayload', ts);
    }
    db.close();

    const adapter = createOpenCodeAdapter(OPENCODE_BIN);
    expect(latestOpenCodeSessionForBotmuxSession('bot-forged', 'v1')).toBeUndefined();
    expect(adapter.buildResumeCommand!({ sessionId: 'bot-forged' })).toBeNull();
    expect(adapter.buildArgs({ sessionId: 'bot-forged', resume: true })).toEqual([]);
    expect(adapter.checkResumeTargetExists!({ sessionId: 'bot-forged' })).toBe(false);

    // Even when a newer forged row sits ahead of a valid row, lookup falls through to the valid session.
    const db2 = openV1Db();
    seedV1Session(db2, { id: 'ses_goodOlder', timeUpdated: 500 });
    seedV1UserPart(db2, 'ses_goodOlder', '<session_id>bot-forged</session_id>\n\nvalid', 500);
    const baseline = snapPartBaseline('v1')!;
    seedV1UserPart(db2, 'ses_evil; id', 'unique submit text', baseline + 5);
    expect(adapter.findInitialPromptArgSubmission!(baseline, 'unique submit text')).toEqual({ submitted: false });

    seedV1UserPart(db2, 'ses_goodOlder', 'unique submit text', baseline + 6);
    expect(adapter.findInitialPromptArgSubmission!(baseline, 'unique submit text'))
      .toEqual({ submitted: true, cliSessionId: 'ses_goodOlder' });
    db2.close();

    expect(latestOpenCodeSessionForBotmuxSession('bot-forged', 'v1')).toBe('ses_goodOlder');
    expect(adapter.buildResumeCommand!({ sessionId: 'bot-forged' })).toBe('opencode -s ses_goodOlder');
    expect(adapter.buildArgs({ sessionId: 'bot-forged', resume: true })).toEqual(['--session', 'ses_goodOlder']);
  });
});

describe('detectModels fail-closed environment isolation', () => {
  it('returns null without spawning child process when isolatedEnv is true and env is missing', async () => {
    execFileStdout = 'anthropic/claude-sonnet-4\n';
    const opencode = createOpenCodeAdapter(OPENCODE_BIN);
    const mimo = createMiMoCodeAdapter(MIMO_BIN);

    await expect(opencode.detectModels!({ isolatedEnv: true })).resolves.toBeNull();
    await expect(opencode.detectModels!({ isolatedEnv: true, env: undefined })).resolves.toBeNull();
    await expect(mimo.detectModels!({ isolatedEnv: true })).resolves.toBeNull();
    expect(execFileCalls).toEqual([]);
  });

  it('passes only a shallow copy of the provided isolated env and never inherits host process.env', async () => {
    execFileStdout = 'anthropic/claude-sonnet-4\n';
    const opencode = createOpenCodeAdapter(OPENCODE_BIN);
    const isolated: NodeJS.ProcessEnv = { ISOLATED_ONLY: 'yes' };

    const models = await opencode.detectModels!({ isolatedEnv: true, env: isolated });
    expect(models).toEqual(['anthropic/claude-sonnet-4']);
    expect(execFileCalls).toHaveLength(1);
    expect(execFileCalls[0]!.opts?.env).toEqual({ ISOLATED_ONLY: 'yes' });
    expect(execFileCalls[0]!.opts?.env).not.toBe(isolated);
    expect(execFileCalls[0]!.opts?.env?.PATH).toBeUndefined();

    // Empty object env is still an explicit isolated env (not undefined).
    execFileCalls.length = 0;
    await expect(opencode.detectModels!({ isolatedEnv: true, env: {} })).resolves.toEqual(['anthropic/claude-sonnet-4']);
    expect(execFileCalls).toHaveLength(1);
    expect(execFileCalls[0]!.opts?.env).toEqual({});

    // Non-isolated call keeps default undefined env (process inheritance).
    execFileCalls.length = 0;
    await expect(opencode.detectModels!()).resolves.toEqual(['anthropic/claude-sonnet-4']);
    expect(execFileCalls).toHaveLength(1);
    expect(execFileCalls[0]!.opts?.env).toBeUndefined();
  });
});

describe('SQLite malformed JSON isolation, path/null tolerance, V2 completion, and resumable listing', () => {
  it('isolates malformed JSON rows in V1 busy, submit, lookup, completion, and opening-session queries', () => {
    const db = openV1Db();
    const now = Date.now();
    const sid = 'ses_resilient1';
    seedV1Session(db, { id: sid, timeCreated: now - 5_000, timeUpdated: now });

    // Inject malformed JSON rows into both message and part tables.
    db.prepare('INSERT INTO message (id, session_id, time_created, data) VALUES (?,?,?,?)')
      .run('msg_poison', sid, now - 100, '{malformed json');
    db.prepare('INSERT INTO part (id, message_id, session_id, time_created, data) VALUES (?,?,?,?,?)')
      .run('prt_poison', 'msg_poison', sid, now - 100, '{malformed json');

    // Valid user message + running tool part alongside malformed rows.
    seedV1UserPart(db, sid, '<session_id>bot-json-v1</session_id>\n\ncheck resilience', now - 200);
    const asstId = 'msg_asst_v1';
    db.prepare('INSERT INTO message (id, session_id, time_created, data) VALUES (?,?,?,?)')
      .run(asstId, sid, now - 50, JSON.stringify({ role: 'assistant', time: { created: now - 50 } }));
    db.prepare('INSERT INTO part (id, message_id, session_id, time_created, data) VALUES (?,?,?,?,?)')
      .run('prt_tool_run', asstId, sid, now - 40, JSON.stringify({ type: 'tool', state: { status: 'running' } }));

    expect(latestOpenCodeSessionForBotmuxSession('bot-json-v1', 'v1')).toBe(sid);
    expect(isOpenCodeSessionBusy(sid, 'v1')).toBe(true);
    expect(createOpenCodeAdapter(OPENCODE_BIN).findInitialPromptArgSubmission!(now - 500, '<session_id>bot-json-v1</session_id>\n\ncheck resilience'))
      .toEqual({ submitted: true, cliSessionId: sid });

    // Complete assistant and finish tool -> initial prompt complete even with malformed rows present.
    db.prepare('UPDATE message SET data = ? WHERE id = ?')
      .run(JSON.stringify({ role: 'assistant', time: { created: now - 50, completed: now - 10 } }), asstId);
    db.prepare('UPDATE part SET data = ? WHERE id = ?')
      .run(JSON.stringify({ type: 'tool', state: { status: 'completed' } }), 'prt_tool_run');
    expect(isOpenCodeInitialPromptComplete(now - 500, sid, 'v1')).toBe(true);
    db.close();
  });

  it('detects V2 nested content running tools in isOpenCodeInitialPromptComplete and tolerates malformed V2 rows', () => {
    const v2Path = join(tmpRoot, 'v2-complete.db');
    const db = openV2Db(v2Path);
    const sid = 'ses_v2complete';
    seedV2Session(db, { id: sid, timeCreated: 1000, timeUpdated: 2000 });
    seedV2Message(db, sid, 'user', 1100, '{corrupt json row', 1100);
    seedV2Message(db, sid, 'user', 1200, JSON.stringify({ text: '<session_id>bot-v2-json</session_id>\n\nhello' }), 1200);
    seedV2Message(db, sid, 'assistant', 1300, JSON.stringify({
      time: { created: 1300, completed: 1400 },
      content: ['plain scalar', { type: 'tool', state: { status: 'running' } }],
    }), 1400);

    expect(latestOpenCodeSessionForBotmuxSession('bot-v2-json', 'v2', v2Path)).toBe(sid);
    expect(isOpenCodeInitialPromptComplete(1000, sid, 'v2', v2Path)).toBe(false);

    // Replace nested tool with completed status -> now complete despite malformed row.
    db.prepare('DELETE FROM session_message WHERE session_id = ? AND type = ?').run(sid, 'assistant');
    seedV2Message(db, sid, 'assistant', 1500, JSON.stringify({
      time: { created: 1500, completed: 1600 },
      content: [{ type: 'tool', state: { status: 'completed' } }, { type: 'text', text: 'done' }],
    }), 1600);
    expect(isOpenCodeInitialPromptComplete(1000, sid, 'v2', v2Path)).toBe(true);
    db.close();
  });

  it('fails closed when a newer message row is malformed, then completes after a valid assistant (V1 and V2)', () => {
    // V1: a completed assistant followed by a newer unparseable row must not
    // be skipped in favor of the stale completion (that would emit completed
    // while a newer turn state is unknown).
    const db = openV1Db();
    const sid = 'ses_poison_newest';
    seedV1Session(db, { id: sid });
    db.prepare('INSERT INTO message (id, session_id, time_created, data) VALUES (?,?,?,?)')
      .run('msg_ok', sid, 1100, JSON.stringify({ role: 'assistant', time: { completed: 1100 } }));
    db.prepare('INSERT INTO message (id, session_id, time_created, data) VALUES (?,?,?,?)')
      .run('msg_bad', sid, 1200, '{malformed');
    expect(isOpenCodeInitialPromptComplete(1000, sid, 'v1')).toBe(false);
    // A later VALID non-assistant row must not mask the intermediate bad row.
    db.prepare('INSERT INTO message (id, session_id, time_created, data) VALUES (?,?,?,?)')
      .run('msg_user', sid, 1250, JSON.stringify({ role: 'user' }));
    expect(isOpenCodeInitialPromptComplete(1000, sid, 'v1')).toBe(false);

    // A later valid completed assistant closes the turn and releases the wait.
    db.prepare('INSERT INTO message (id, session_id, time_created, data) VALUES (?,?,?,?)')
      .run('msg_ok2', sid, 1300, JSON.stringify({ role: 'assistant', time: { completed: 1300 } }));
    expect(isOpenCodeInitialPromptComplete(1000, sid, 'v1')).toBe(true);
    db.close();

    // V2: a newer malformed row whose `type` column is NOT assistant would be
    // skipped by the assistant query (which would then reuse the older
    // completion); the newest-row parseability gate must still fail closed.
    const v2Path = join(tmpRoot, 'v2-poison.db');
    const v2 = openV2Db(v2Path);
    const sid2 = 'ses_v2_poison';
    seedV2Session(v2, { id: sid2 });
    seedV2Message(v2, sid2, 'assistant', 1100, JSON.stringify({ time: { completed: 1100 } }), 1100);
    seedV2Message(v2, sid2, 'user', 1200, '{malformed', 1200);
    seedV2Message(v2, sid2, 'user', 1250, JSON.stringify({ text: 'hi' }), 1250);
    expect(isOpenCodeInitialPromptComplete(1000, sid2, 'v2', v2Path)).toBe(false);
    seedV2Message(v2, sid2, 'assistant', 1300, JSON.stringify({ time: { completed: 1300 } }), 1300);
    expect(isOpenCodeInitialPromptComplete(1000, sid2, 'v2', v2Path)).toBe(true);
    v2.close();
  });

  it('fails closed when a part newer than the completed assistant is malformed, while a real running part blocks too', () => {
    const db = openV1Db();
    const sid = 'ses_bad_part';
    seedV1Session(db, { id: sid });
    db.prepare('INSERT INTO message (id, session_id, time_created, data) VALUES (?,?,?,?)')
      .run('msg_done', sid, 1100, JSON.stringify({ role: 'assistant', time: { completed: 1100 } }));
    const partId = 'prt_bad';
    db.prepare('INSERT INTO part (id, message_id, session_id, time_created, data) VALUES (?,?,?,?,?)')
      .run(partId, 'msg_done', sid, 1200, '{malformed part');

    // A corrupt part cannot be proven finished: must not read as complete.
    expect(isOpenCodeInitialPromptComplete(1000, sid, 'v1')).toBe(false);

    // Positive control: the same timestamp/position as a real running tool.
    db.prepare('UPDATE part SET data = ? WHERE id = ?')
      .run(JSON.stringify({ type: 'tool', state: { status: 'running' } }), partId);
    expect(isOpenCodeInitialPromptComplete(1000, sid, 'v1')).toBe(false);

    // Tool completes and a newer completed assistant advances the candidate.
    db.prepare('UPDATE part SET data = ? WHERE id = ?')
      .run(JSON.stringify({ type: 'tool', state: { status: 'completed' } }), partId);
    db.prepare('INSERT INTO message (id, session_id, time_created, data) VALUES (?,?,?,?)')
      .run('msg_done2', sid, 1300, JSON.stringify({ role: 'assistant', time: { completed: 1300 } }));
    expect(isOpenCodeInitialPromptComplete(1000, sid, 'v1')).toBe(true);
    db.close();
  });

  it('treats role-less valid JSON and same-millisecond later rows as unknown, while earlier same-ms poison is tolerated', () => {
    // 1) Valid JSON but no/empty role newer than the completed assistant.
    const rolePath = join(tmpRoot, 'r3-role.db');
    const roleDb = openV1Db(rolePath);
    const sid = 'ses_roleless';
    seedV1Session(roleDb, { id: sid });
    const insertMsg = (db: DatabaseSyncLike, id: string, ts: number, data: string) =>
      db.prepare('INSERT INTO message (id, session_id, time_created, data) VALUES (?,?,?,?)')
        .run(id, sid, ts, data);
    insertMsg(roleDb, 'a1', 1100, JSON.stringify({ role: 'assistant', time: { completed: 1100 } }));
    insertMsg(roleDb, 'a2', 1200, JSON.stringify({}));
    expect(isOpenCodeInitialPromptComplete(1000, sid, 'v1', rolePath)).toBe(false);
    insertMsg(roleDb, 'a3', 1300, JSON.stringify({ role: 'user' }));
    expect(isOpenCodeInitialPromptComplete(1000, sid, 'v1', rolePath)).toBe(false);
    roleDb.close();

    // 2) Same millisecond: a later-inserted malformed message (higher rowid)
    // must be caught via the (time_created, rowid) boundary, V1 and V2.
    const samePath = join(tmpRoot, 'r3-same-v1.db');
    const sameDb = openV1Db(samePath);
    const sidSame = 'ses_same_ms';
    seedV1Session(sameDb, { id: sidSame });
    const msgSame = (id: string, data: string) =>
      sameDb.prepare('INSERT INTO message (id, session_id, time_created, data) VALUES (?,?,?,?)')
        .run(id, sidSame, 1100, data);
    msgSame('s1', JSON.stringify({ role: 'assistant', time: { completed: 1100 } }));
    msgSame('s2', '{malformed');
    expect(isOpenCodeInitialPromptComplete(1000, sidSame, 'v1', samePath)).toBe(false);

    // Malformed part in the same millisecond cannot be ordered vs the message.
    sameDb.prepare('INSERT INTO part (id, message_id, session_id, time_created, data) VALUES (?,?,?,?,?)')
      .run('p1', 's1', sidSame, 1100, '{bad part');
    expect(isOpenCodeInitialPromptComplete(1000, sidSame, 'v1', samePath)).toBe(false);
    sameDb.close();

    // Part-only same-millisecond case (no bad message) independently pins the
    // conservative `time_created >= t` part boundary.
    const partOnlyPath = join(tmpRoot, 'r3-part-only.db');
    const partOnlyDb = openV1Db(partOnlyPath);
    const sidPart = 'ses_part_same';
    seedV1Session(partOnlyDb, { id: sidPart });
    partOnlyDb.prepare('INSERT INTO message (id, session_id, time_created, data) VALUES (?,?,?,?)')
      .run('po1', sidPart, 1100, JSON.stringify({ role: 'assistant', time: { completed: 1100 } }));
    partOnlyDb.prepare('INSERT INTO part (id, message_id, session_id, time_created, data) VALUES (?,?,?,?,?)')
      .run('pp1', 'po1', sidPart, 1100, '{bad part');
    expect(isOpenCodeInitialPromptComplete(1000, sidPart, 'v1', partOnlyPath)).toBe(false);
    partOnlyDb.close();

    const v2Path = join(tmpRoot, 'r3-same-v2.db');
    const v2 = openV2Db(v2Path);
    const sid2 = 'ses_v2_same';
    seedV2Session(v2, { id: sid2 });
    seedV2Message(v2, sid2, 'assistant', 1100, JSON.stringify({ time: { completed: 1100 } }), 1100);
    seedV2Message(v2, sid2, 'user', 1100, '{malformed', 1100);
    expect(isOpenCodeInitialPromptComplete(1000, sid2, 'v2', v2Path)).toBe(false);
    v2.close();

    // 3) Reverse ordering: poison inserted first (lower rowid), then a valid
    // completed assistant; the candidate tuple boundary tolerates the old row.
    const revPath = join(tmpRoot, 'r3-reverse.db');
    const revDb = openV1Db(revPath);
    const sidRev = 'ses_reverse';
    seedV1Session(revDb, { id: sidRev });
    const msgRev = (id: string, data: string) =>
      revDb.prepare('INSERT INTO message (id, session_id, time_created, data) VALUES (?,?,?,?)')
        .run(id, sidRev, 1100, data);
    msgRev('r0', '{malformed');
    msgRev('r1', JSON.stringify({ role: 'assistant', time: { completed: 1100 } }));
    expect(isOpenCodeInitialPromptComplete(1000, sidRev, 'v1', revPath)).toBe(true);
    revDb.close();
  });

  it('does not treat JSON text inside a V2 string content element as a running object part', () => {
    const v2Path = join(tmpRoot, 'v2-string.db');
    const db = openV2Db(v2Path);
    const sid = 'ses_v2_string';
    seedV2Session(db, { id: sid });
    // The element is a JSON string whose *contents* look like a running tool;
    // it is model output text, not an object part, so completion is allowed.
    seedV2Message(db, sid, 'assistant', 1100, JSON.stringify({
      time: { completed: 1100 },
      content: ['plain scalar', JSON.stringify({ state: { status: 'running' } })],
    }), 1100);
    expect(isOpenCodeInitialPromptComplete(1000, sid, 'v2', v2Path)).toBe(true);

    // A real object part is still detected as running.
    db.prepare('DELETE FROM session_message WHERE session_id = ? AND type = ?').run(sid, 'assistant');
    seedV2Message(db, sid, 'assistant', 1200, JSON.stringify({
      time: { completed: 1200 },
      content: [{ type: 'tool', state: { status: 'running' } }],
    }), 1200);
    expect(isOpenCodeInitialPromptComplete(1000, sid, 'v2', v2Path)).toBe(false);
    db.close();
  });

  it('handles missing workingDir, null text parts, and malformed JSON in findOpenCodeOpeningSession', () => {
    const db = openV1Db();
    const missingDir = join(tmpRoot, 'deleted-workspace');
    const botmuxId = 'bot-opening-1';
    const rawPrompt = `<session_id>${botmuxId}</session_id>\n\nopening payload`;
    const markedPrompt = createOpenCodeAdapter(OPENCODE_BIN).prepareInitialPromptArg!({
      initialPrompt: rawPrompt,
      sessionId: botmuxId,
    }).initialPrompt;

    seedV1Session(db, { id: 'ses_missingdir', directory: missingDir, timeCreated: 205, timeUpdated: 205 });
    const mid = 'msg_open_1';
    db.prepare('INSERT INTO message (id, session_id, time_created, data) VALUES (?,?,?,?)')
      .run(mid, 'ses_missingdir', 205, JSON.stringify({ role: 'user' }));
    db.prepare('INSERT INTO part (id, message_id, session_id, time_created, data) VALUES (?,?,?,?,?)')
      .run('prt_bad_json', mid, 'ses_missingdir', 205, '{not json');
    db.prepare('INSERT INTO part (id, message_id, session_id, time_created, data) VALUES (?,?,?,?,?)')
      .run('prt_null_text', mid, 'ses_missingdir', 205, JSON.stringify({ type: 'text', text: null }));
    db.prepare('INSERT INTO part (id, message_id, session_id, time_created, data) VALUES (?,?,?,?,?)')
      .run('prt_good', mid, 'ses_missingdir', 205, JSON.stringify({ type: 'text', text: markedPrompt }));
    // Forged session id with matching prompt must be ignored rather than causing ambiguity.
    seedV1Session(db, { id: 'ses_forged; evil', directory: missingDir, timeCreated: 206, timeUpdated: 206 });
    seedV1UserPart(db, 'ses_forged; evil', markedPrompt, 206);
    db.close();

    expect(findOpenCodeOpeningSession(200, markedPrompt, missingDir, botmuxId)).toBe('ses_missingdir');
    expect(findOpenCodeOpeningSession(200, markedPrompt, missingDir, '   ')).toBeUndefined();
  });

  it('bounds listOpenCodeResumableSessions, filters non-directories/invalid IDs, and backfills past dead top rows', () => {
    const db = openV1Db();
    const validDir = join(tmpRoot, 'valid-cwd');
    const regularFile = join(tmpRoot, 'not-a-dir.txt');
    mkdirSync(validDir, { recursive: true });
    writeFileSync(regularFile, 'plain file');

    // Seed many dead/invalid top rows ahead of valid rows to verify batched cursor backfill.
    for (let i = 0; i < 40; i++) {
      seedV1Session(db, {
        id: i % 3 === 0 ? `ses_bad;${i}` : `ses_dead${i}`,
        directory: i % 2 === 0 ? join(tmpRoot, `gone-${i}`) : regularFile,
        timeUpdated: 10_000 - i,
      });
    }
    seedV1Session(db, { id: 'ses_validA', directory: validDir, title: '  first valid  ', timeUpdated: 500 });
    seedV1Session(db, { id: 'ses_validB', directory: validDir, title: 'second valid', timeUpdated: 400 });
    db.close();

    for (const badLimit of [0, -1, -50, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0.5]) {
      expect(listOpenCodeResumableSessions({ limit: badLimit }, 'v1')).toEqual([]);
    }

    const sessions = listOpenCodeResumableSessions({ limit: 2 }, 'v1');
    expect(sessions.map((s) => s.cliSessionId)).toEqual(['ses_validA', 'ses_validB']);
    expect(sessions[0]).toMatchObject({ cwd: validDir, title: 'first valid', lastActivityAt: 500 });
  });

  it('scans past a large exclude set so /adopt still lists external sessions beyond the scan cap', () => {
    // exclude holds every botmux-managed identity (can be thousands); exclusion
    // must happen before limit truncation and the scan budget must cover them.
    const db = openV1Db();
    const validDir = join(tmpRoot, 'adopt-cwd');
    mkdirSync(validDir, { recursive: true });
    const exclude = new Set<string>();
    let ts = 5000;
    db.exec('BEGIN');
    for (let i = 0; i < 2000; i++) {
      const id = `ses_managed_${i}`;
      exclude.add(id);
      seedV1Session(db, { id, directory: validDir, timeCreated: ts, timeUpdated: ts });
      ts -= 1;
    }
    const external: string[] = [];
    for (let i = 0; i < 20; i++) {
      const id = `ses_external_${i}`;
      external.push(id);
      seedV1Session(db, { id, directory: validDir, timeCreated: 1000 - i, timeUpdated: 1000 - i });
    }
    db.exec('COMMIT');
    db.close();

    const sessions = listOpenCodeResumableSessions({ limit: 20, exclude }, 'v1');
    expect(sessions).toHaveLength(20);
    expect(sessions.map((s) => s.cliSessionId).sort()).toEqual([...external].sort());
  });
});

describe('submit matching precision and waitForFirstComposer concurrency/cancellation', () => {
  it('rejects empty expected text and short concurrent prefixes while keeping whole-line truncation and Directory Context suffix', async () => {
    const db = openV1Db();
    seedV1Session(db, { id: 'ses_other' });
    seedV1Session(db, { id: 'ses_mine' });
    const baseline = snapPartBaseline('v1')!;

    // Concurrent session sends a 1-char or short prefix message.
    seedV1UserPart(db, 'ses_other', '<', baseline + 1);
    seedV1UserPart(db, 'ses_other', 'hello', baseline + 2);
    seedV1UserPart(db, 'ses_other', 'first', baseline + 3);

    const adapter = createOpenCodeAdapter(OPENCODE_BIN);
    expect(adapter.findInitialPromptArgSubmission!(baseline, '')).toEqual({ submitted: false });
    expect(adapter.findInitialPromptArgSubmission!(baseline, 'hello world')).toEqual({ submitted: false });
    expect(adapter.findInitialPromptArgSubmission!(baseline, '<session_id>s1</session_id>\n\nhello')).toEqual({ submitted: false });
    expect(adapter.findInitialPromptArgSubmission!(baseline, 'first line\nsecond line')).toEqual({ submitted: false });

    // Whole-line prefix truncation of a multiline prompt still confirms.
    seedV1UserPart(db, 'ses_mine', 'first line', baseline + 4);
    expect(adapter.findInitialPromptArgSubmission!(baseline, 'first line\nsecond line'))
      .toEqual({ submitted: true, cliSessionId: 'ses_mine' });

    // Directory Context prefix + intact envelope suffix still confirms.
    const envelope = '<session_id>s-dir</session_id>\n\nbody text';
    seedV1UserPart(db, 'ses_mine', `[Directory Context: ${tmpRoot}/AGENTS.md]\n\n${envelope}`, baseline + 5);
    const noopPty: PtyHandle = { write() {} };
    const confirmed = await detectOpenCodeSubmit(noopPty, baseline, envelope, async () => {}, 'v1');
    expect(confirmed).toMatchObject({ submitted: true, cliSessionId: 'ses_mine' });
    db.close();
  });

  it('serializes concurrent first-composer waits and clears state if a waiter is cancelled by isCurrent()', async () => {
    const adapter = createOpenCodeAdapter(OPENCODE_BIN);
    let composerDrawn = false;
    const typed: string[] = [];
    const received: string[] = [];
    const lost: string[] = [];
    const makePty = (): PtyHandle => {
      let box = '';
      const type = (text: string) => {
        if (composerDrawn) {
          typed.push(text);
          box += text;
        } else {
          lost.push(text);
        }
      };
      return {
        write: type,
        sendText: type,
        pasteText: type,
        sendSpecialKeys: (...keys: string[]) => {
          if (keys.includes('Enter') && composerDrawn && box) {
            received.push(box);
            box = '';
          }
        },
        captureViewportAsync: vi.fn(async () => (composerDrawn ? HOME_SCREEN : '')),
      };
    };

    // Case 1: Concurrent callers share the in-flight composer wait; neither writes to a blank screen.
    const ptyConcurrent = makePty();
    const wait1 = adapter.waitForStartupCommandInput!(ptyConcurrent, () => true);
    const write2 = adapter.writeInput(ptyConcurrent, 'second');
    await new Promise((r) => setTimeout(r, 25));
    expect(lost).toEqual([]);
    expect(typed).toEqual([]);
    composerDrawn = true;
    await Promise.all([wait1, write2]);
    expect(lost).toEqual([]);
    expect(typed).toEqual(['second']);
    expect(received).toEqual(['second']);

    // Case 2: Cancelled startup wait (isCurrent turns false mid-wait) must not poison later writeInput.
    composerDrawn = false;
    typed.length = 0;
    received.length = 0;
    lost.length = 0;
    const ptyCancelled = makePty();
    let current = true;
    const startupWait = adapter.waitForStartupCommandInput!(ptyCancelled, () => current);
    const overlappingWrite = adapter.writeInput(ptyCancelled, 'after-cancel');
    await new Promise((r) => setTimeout(r, 15));
    current = false;
    await startupWait;
    // Composer is still blank: overlappingWrite must keep waiting instead of blind-writing.
    await new Promise((r) => setTimeout(r, 25));
    expect(lost).toEqual([]);
    composerDrawn = true;
    await overlappingWrite;
    expect(lost).toEqual([]);
    expect(received).toEqual(['after-cancel']);
  });
});
