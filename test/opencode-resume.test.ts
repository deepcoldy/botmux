/**
 * OpenCode resume 单测：用假 opencode.db（XDG_DATA_HOME 指向临时目录）驱动
 * 适配器的 SQLite 路径 —— buildArgs 的 --session 解析与文本反查兜底、
 * checkResumeTargetExists 预检、listResumableSessions、writeInput 的
 * DB 提交验证 + cliSessionId 捕获。
 *
 * Run:  pnpm vitest run test/opencode-resume.test.ts
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';

import {
  createOpenCodeAdapter,
  detectOpenCodeSubmit,
  findOpenCodeOpeningSession,
  isOpenCodeInitialPromptComplete,
  snapPartBaseline,
} from '../src/adapters/cli/opencode.js';
import { opencodeDbPath } from '../src/services/opencode-paths.js';
import type { PtyHandle } from '../src/adapters/cli/types.js';

const BOTMUX_SESSION_ID = '0a1b2c3d-1111-4222-8333-444455556666';

let tmpRoot: string;
let savedXdg: string | undefined;

function openDb(): DatabaseSync {
  const dbPath = opencodeDbPath();
  mkdirSync(join(dbPath, '..'), { recursive: true });
  const db = new DatabaseSync(dbPath);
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

let idSeq = 0;

function seedSession(db: DatabaseSync, opts: {
  id: string; directory?: string; title?: string; parentId?: string | null;
  timeUpdated?: number; timeArchived?: number | null;
}): void {
  db.prepare('INSERT INTO session (id, parent_id, directory, title, time_created, time_updated, time_archived) VALUES (?,?,?,?,?,?,?)')
    .run(opts.id, opts.parentId ?? null, opts.directory ?? tmpRoot, opts.title ?? 'seeded', opts.timeUpdated ?? 1000, opts.timeUpdated ?? 1000, opts.timeArchived ?? null);
}

function seedUserPart(db: DatabaseSync, sessionId: string, text: string, timeCreated: number): void {
  const mid = `msg_${++idSeq}`;
  db.prepare('INSERT INTO message (id, session_id, time_created, data) VALUES (?,?,?,?)')
    .run(mid, sessionId, timeCreated, JSON.stringify({ role: 'user' }));
  db.prepare('INSERT INTO part (id, message_id, session_id, time_created, data) VALUES (?,?,?,?,?)')
    .run(`prt_${++idSeq}`, mid, sessionId, timeCreated, JSON.stringify({ type: 'text', text }));
}

function seedCompletedAssistantMessage(db: DatabaseSync, sessionId: string, timeCreated: number): void {
  db.prepare('INSERT INTO message (id, session_id, time_created, data) VALUES (?,?,?,?)')
    .run(`msg_${++idSeq}`, sessionId, timeCreated, JSON.stringify({
      role: 'assistant', time: { completed: timeCreated },
    }));
}

function seedRunningToolPart(db: DatabaseSync, sessionId: string, timeCreated: number): void {
  db.prepare('INSERT INTO part (id, message_id, session_id, time_created, data) VALUES (?,?,?,?,?)')
    .run(`prt_${++idSeq}`, `msg_${++idSeq}`, sessionId, timeCreated, JSON.stringify({
      type: 'tool', state: { status: 'running' },
    }));
}

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'oc-resume-unit-'));
  savedXdg = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = tmpRoot;
});

afterEach(() => {
  if (savedXdg === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = savedXdg;
  rmSync(tmpRoot, { recursive: true, force: true });
});

function prepareOpeningPrompt(initialPrompt: string, sessionId = BOTMUX_SESSION_ID): string {
  return createOpenCodeAdapter().prepareInitialPromptArg!({ initialPrompt, sessionId }).initialPrompt;
}

it('binds a fresh opening only to a unique new session with the full prompt', () => {
  const db = openDb();
  const rawPrompt = `<session_id>${BOTMUX_SESSION_ID}</session_id>\n\nfirst prompt`;
  const prompt = prepareOpeningPrompt(rawPrompt);
  const previousGeneration = prepareOpeningPrompt(rawPrompt);
  expect(previousGeneration).not.toBe(prompt);
  try {
    // Raw text and another spawn's marker are never opening evidence for this generation.
    seedSession(db, { id: 'ses_unmarked', timeUpdated: 201 });
    seedUserPart(db, 'ses_unmarked', rawPrompt, 201);
    expect(findOpenCodeOpeningSession(200, rawPrompt, tmpRoot, BOTMUX_SESSION_ID)).toBeUndefined();
    seedSession(db, { id: 'ses_previous', timeUpdated: 201 });
    seedUserPart(db, 'ses_previous', previousGeneration, 201);
    expect(findOpenCodeOpeningSession(200, prompt, tmpRoot, BOTMUX_SESSION_ID)).toBeUndefined();
    seedSession(db, { id: 'ses_old', timeUpdated: 100 });
    seedUserPart(db, 'ses_old', prompt, 201);
    expect(findOpenCodeOpeningSession(200, prompt, tmpRoot, BOTMUX_SESSION_ID)).toBeUndefined();
    seedSession(db, { id: 'ses_other', timeUpdated: 202 });
    seedUserPart(db, 'ses_other', 'first', 203);
    seedUserPart(db, 'ses_other', prompt, 204);
    expect(findOpenCodeOpeningSession(200, prompt, tmpRoot, BOTMUX_SESSION_ID)).toBeUndefined();

    seedSession(db, { id: 'ses_foreign', directory: join(tmpRoot, 'other'), timeUpdated: 202 });
    seedUserPart(db, 'ses_foreign', prompt, 203);
    expect(findOpenCodeOpeningSession(200, prompt, tmpRoot, BOTMUX_SESSION_ID)).toBeUndefined();
    seedSession(db, { id: 'ses_own', timeUpdated: 205 });
    seedUserPart(db, 'ses_own', '[Directory Context: /tmp/AGENTS.md]\n\n' + prompt, 206);
    expect(findOpenCodeOpeningSession(200, prompt, tmpRoot, BOTMUX_SESSION_ID)).toBe('ses_own');

    seedSession(db, { id: 'ses_duplicate', timeUpdated: 207 });
    seedUserPart(db, 'ses_duplicate', prompt, 208);
    expect(findOpenCodeOpeningSession(200, prompt, tmpRoot, BOTMUX_SESSION_ID)).toBeUndefined();
  } finally {
    db.close();
  }
});

it('counts distinct sessions, not text parts, when one opening message has several matches', () => {
  const db = openDb();
  const prompt = prepareOpeningPrompt(`<session_id>${BOTMUX_SESSION_ID}</session_id>\n\nmulti part prompt`);
  try {
    seedSession(db, { id: 'ses_multi', timeUpdated: 301 });
    const mid = 'msg_multi_1';
    db.prepare('INSERT INTO message (id, session_id, time_created, data) VALUES (?,?,?,?)')
      .run(mid, 'ses_multi', 301, JSON.stringify({ role: 'user' }));
    db.prepare('INSERT INTO part (id, message_id, session_id, time_created, data) VALUES (?,?,?,?,?)')
      .run('prt_multi_1', mid, 'ses_multi', 301, JSON.stringify({ type: 'text', text: prompt }));
    db.prepare('INSERT INTO part (id, message_id, session_id, time_created, data) VALUES (?,?,?,?,?)')
      .run('prt_multi_2', mid, 'ses_multi', 301, JSON.stringify({ type: 'text', text: prompt }));
    expect(findOpenCodeOpeningSession(300, prompt, tmpRoot, BOTMUX_SESSION_ID)).toBe('ses_multi');
  } finally {
    db.close();
  }
});

describe('opencode buildArgs resume', () => {
  it('falls back to the <session_id> text lookup when no cliSessionId persisted', () => {
    const db = openDb();
    seedSession(db, { id: 'ses_old', timeUpdated: 1000 });
    seedSession(db, { id: 'ses_new', timeUpdated: 2000 });
    seedUserPart(db, 'ses_old', `<session_id>${BOTMUX_SESSION_ID}</session_id>\n\nhi`, 1000);
    seedUserPart(db, 'ses_new', `<session_id>${BOTMUX_SESSION_ID}</session_id>\n\nlater turn`, 2000);
    db.close();

    const adapter = createOpenCodeAdapter();
    const args = adapter.buildArgs({ sessionId: BOTMUX_SESSION_ID, resume: true });
    // 命中最近的那个 OpenCode 会话（同一 botmux 会话曾 fresh 降级重开时取最新）
    expect(args).toEqual(['--session', 'ses_new']);
  });

  it('prefers the persisted cliSessionId over the text lookup', () => {
    const db = openDb();
    seedSession(db, { id: 'ses_bytext' });
    seedUserPart(db, 'ses_bytext', `<session_id>${BOTMUX_SESSION_ID}</session_id>`, 1000);
    db.close();

    const adapter = createOpenCodeAdapter();
    const args = adapter.buildArgs({ sessionId: BOTMUX_SESSION_ID, resume: true, resumeSessionId: 'ses_persisted' });
    expect(args).toEqual(['--session', 'ses_persisted']);
  });

  it('keeps model flag ordering with --session', () => {
    const adapter = createOpenCodeAdapter();
    const args = adapter.buildArgs({ sessionId: BOTMUX_SESSION_ID, resume: true, resumeSessionId: 'ses_x', model: 'anthropic/claude-sonnet-4' });
    expect(args).toEqual(['--model', 'anthropic/claude-sonnet-4', '--session', 'ses_x']);
  });
});

describe('opencode checkResumeTargetExists', () => {
  it('true when the session row exists', () => {
    const db = openDb();
    seedSession(db, { id: 'ses_here' });
    db.close();
    const adapter = createOpenCodeAdapter();
    expect(adapter.checkResumeTargetExists!({ sessionId: BOTMUX_SESSION_ID, cliSessionId: 'ses_here' })).toBe(true);
  });

  it('false when the session row is gone (prevents "Session not found" crash-loop)', () => {
    const db = openDb();
    seedSession(db, { id: 'ses_other' });
    db.close();
    const adapter = createOpenCodeAdapter();
    expect(adapter.checkResumeTargetExists!({ sessionId: BOTMUX_SESSION_ID, cliSessionId: 'ses_gone' })).toBe(false);
  });

  it('false when nothing resolvable (fresh fallback with user notice)', () => {
    openDb().close();
    const adapter = createOpenCodeAdapter();
    expect(adapter.checkResumeTargetExists!({ sessionId: BOTMUX_SESSION_ID })).toBe(false);
  });

  it('undefined when the DB does not exist (secondary guard handles it)', () => {
    const adapter = createOpenCodeAdapter();
    expect(adapter.checkResumeTargetExists!({ sessionId: BOTMUX_SESSION_ID, cliSessionId: 'ses_x' })).toBeUndefined();
  });
});

describe('opencode buildResumeCommand', () => {
  it('emits opencode -s with the known id', () => {
    const adapter = createOpenCodeAdapter();
    expect(adapter.buildResumeCommand!({ sessionId: BOTMUX_SESSION_ID, cliSessionId: 'ses_abc123' })).toBe('opencode -s ses_abc123');
  });

  it('returns null when nothing resolvable', () => {
    openDb().close();
    const adapter = createOpenCodeAdapter();
    expect(adapter.buildResumeCommand!({ sessionId: BOTMUX_SESSION_ID })).toBeNull();
  });
});

describe('opencode listResumableSessions', () => {
  it('lists top-level, unarchived sessions with existing directories, newest first', async () => {
    const db = openDb();
    seedSession(db, { id: 'ses_a', timeUpdated: 3000, title: 'newest' });
    seedSession(db, { id: 'ses_b', timeUpdated: 2000, title: 'older' });
    seedSession(db, { id: 'ses_child', timeUpdated: 5000, parentId: 'ses_a' });        // 子代理会话
    seedSession(db, { id: 'ses_archived', timeUpdated: 4000, timeArchived: 4100 });     // 已归档
    seedSession(db, { id: 'ses_gone_dir', timeUpdated: 4500, directory: join(tmpRoot, 'no-such-dir') });
    db.close();

    const adapter = createOpenCodeAdapter();
    const rows = await adapter.listResumableSessions!({ limit: 10 });
    expect(rows.map(r => r.cliSessionId)).toEqual(['ses_a', 'ses_b']);
    expect(rows[0]).toMatchObject({ title: 'newest', cwd: tmpRoot, lastActivityAt: 3000 });
  });

  it('applies exclude before limit', async () => {
    const db = openDb();
    seedSession(db, { id: 'ses_live', timeUpdated: 3000 });
    seedSession(db, { id: 'ses_free', timeUpdated: 2000 });
    db.close();

    const adapter = createOpenCodeAdapter();
    const rows = await adapter.listResumableSessions!({ limit: 1, exclude: new Set(['ses_live']) });
    expect(rows.map(r => r.cliSessionId)).toEqual(['ses_free']);
  });
});

describe('opencode initial prompt completion', () => {
  it('requires a completed assistant row after the argv submission baseline', () => {
    const db = openDb();
    seedSession(db, { id: 'ses_target' });
    seedCompletedAssistantMessage(db, 'ses_target', 1_000);
    expect(isOpenCodeInitialPromptComplete(1_000, 'ses_target')).toBe(false);

    seedCompletedAssistantMessage(db, 'ses_target', 2_000);
    expect(isOpenCodeInitialPromptComplete(1_000, 'ses_target')).toBe(true);

    const current = Date.now();
    seedCompletedAssistantMessage(db, 'ses_target', current);
    seedRunningToolPart(db, 'ses_target', current);
    expect(isOpenCodeInitialPromptComplete(1_000, 'ses_target')).toBe(false);
    db.close();
  });
});

// The hidden-schedule-run gate (#1607) concludes "never delivered" only from a
// store it actually read: a read that fails must say so, not look like "no row".
describe('opencode initial prompt argv submission lookup', () => {
  it('finds the prompt once its user row lands after the baseline', () => {
    const db = openDb();
    seedSession(db, { id: 'ses_argv' });
    const adapter = createOpenCodeAdapter();
    const baseline = adapter.captureInitialPromptArgSubmission!()!;
    expect(adapter.findInitialPromptArgSubmission!(baseline, 'scheduled prompt')).toEqual({ submitted: false });

    seedUserPart(db, 'ses_argv', 'scheduled prompt', baseline + 1);
    expect(adapter.findInitialPromptArgSubmission!(baseline, 'scheduled prompt'))
      .toEqual({ submitted: true, cliSessionId: 'ses_argv' });
    db.close();
  });

  it('flags a store it could not read instead of reporting the prompt absent', () => {
    const db = openDb();
    const adapter = createOpenCodeAdapter();
    const baseline = adapter.captureInitialPromptArgSubmission!()!;
    db.close();

    rmSync(opencodeDbPath());
    expect(adapter.findInitialPromptArgSubmission!(baseline, 'scheduled prompt'))
      .toEqual({ submitted: false, unreadable: true });

    writeFileSync(opencodeDbPath(), 'not a sqlite database');
    expect(adapter.findInitialPromptArgSubmission!(baseline, 'scheduled prompt'))
      .toEqual({ submitted: false, unreadable: true });
  });
});

describe('opencode writeInput DB verification', () => {
  function stubPty(onEnter?: () => void): PtyHandle & { enters: number } {
    const handle = {
      enters: 0,
      write(_data: string) { /* raw pty path unused in this stub */ },
      sendText(_text: string) { /* typed */ },
      sendSpecialKeys(..._keys: string[]) {
        handle.enters++;
        onEnter?.();
      },
    };
    return handle;
  }

  it('captures cliSessionId when the user part lands after the baseline', async () => {
    const db = openDb();
    seedSession(db, { id: 'ses_target' });
    seedUserPart(db, 'ses_target', 'earlier turn', 1000);
    const content = `<session_id>${BOTMUX_SESSION_ID}</session_id>\n\nhello from lark`;
    // 模拟 OpenCode：Enter 落下时把 user part 写库
    const pty = stubPty(() => {
      if (pty.enters === 1) seedUserPart(db, 'ses_target', content, Date.now());
    });

    const adapter = createOpenCodeAdapter();
    const result = await adapter.writeInput(pty, content);
    db.close();
    expect(result).toMatchObject({ submitted: true, cliSessionId: 'ses_target' });
  });

  it('confirms a fresh --prompt submission against the pre-spawn baseline', async () => {
    const db = openDb();
    seedSession(db, { id: 'ses_target' });
    const adapter = createOpenCodeAdapter();
    const baseline = adapter.captureInitialPromptArgSubmission!();
    const content = `<session_id>${BOTMUX_SESSION_ID}</session_id>\n\nargv opening`;
    seedUserPart(db, 'ses_target', content, Date.now());

    const result = await adapter.confirmInitialPromptArgSubmission!(baseline, content);
    db.close();

    expect(result).toMatchObject({ submitted: true, cliSessionId: 'ses_target' });
  });

  it('does not re-match an identical pre-existing message (strict > baseline)', async () => {
    const db = openDb();
    seedSession(db, { id: 'ses_target' });
    const content = 'same text resent';
    seedUserPart(db, 'ses_target', content, Date.now());  // 上一轮同文本，就在基线上
    db.close();
    const pty = stubPty();

    const adapter = createOpenCodeAdapter();
    const result = await adapter.writeInput(pty, content);
    expect(result).toMatchObject({ submitted: false });
    expect((result as any).recheck).toBeTypeOf('function');
  }, 15_000);

  it('skips verification for slash commands (TUI command palette, no user row)', async () => {
    openDb().close();
    const events: string[] = [];
    const pty: PtyHandle & { enters: number } = {
      enters: 0,
      write(_data: string) {},
      sendText(text: string) { events.push(`text:${text}`); },
      pasteText(text: string) { events.push(`paste:${text}`); },
      sendSpecialKeys(...keys: string[]) {
        events.push(`key:${keys.join('+')}`);
        pty.enters++;
      },
    };
    const adapter = createOpenCodeAdapter();
    const result = await adapter.writeInput(pty, '/help');
    expect(result).toBeUndefined();
    expect(pty.enters).toBe(1);  // 无重试 Enter，避免误触面板
    expect(events).toEqual(['text:/help', 'key:Enter']);
  });

  it('stays blind (undefined) when the DB is missing', async () => {
    const pty = stubPty();
    const adapter = createOpenCodeAdapter();
    const result = await adapter.writeInput(pty, 'no db yet');
    expect(result).toBeUndefined();
  });

  it('pastes multi-line prompts so OpenCode can use its bracketed-paste path', async () => {
    const db = openDb();
    seedSession(db, { id: 'ses_target' });
    const content = `<botmux_routing>\n${'hint\n'.repeat(200)}</botmux_routing>\n\n<user_message>\nhello\n</user_message>`;
    const events: string[] = [];
    const pty: PtyHandle & { enters: number } = {
      enters: 0,
      write(_data: string) {},
      sendText(text: string) { events.push(`text:${text.length}`); },
      pasteText(text: string) { events.push(`paste:${text.length}`); },
      sendSpecialKeys(...keys: string[]) {
        events.push(`key:${keys.join('+')}`);
        pty.enters++;
        if (pty.enters === 1) seedUserPart(db, 'ses_target', content, Date.now());
      },
    };

    const adapter = createOpenCodeAdapter();
    const result = await adapter.writeInput(pty, content);
    db.close();

    expect(result).toMatchObject({ submitted: true, cliSessionId: 'ses_target' });
    expect(events).toEqual([`paste:${content.length}`, 'key:Enter']);
  });

  it.each([
    ['long deferred first prompt', `FIRST\n${'中文多行 0123456789\n'.repeat(700)}LAST`],
    ['short multiline follow-up', 'first line\nsecond line'],
    ['long single line', '内容'.repeat(100)],
  ])('uses bracketed paste on raw PTY for a %s', async (_label, content) => {
    const db = openDb();
    seedSession(db, { id: 'ses_target' });
    const writes: string[] = [];
    const pty: PtyHandle = {
      write(data) {
        writes.push(data);
        if (data === '\r' && writes[0] === `\x1b[200~${content}\x1b[201~`) {
          seedUserPart(db, 'ses_target', content, Date.now());
        }
      },
    };

    try {
      const result = await createOpenCodeAdapter().writeInput(pty, content);
      expect(result).toMatchObject({ submitted: true, cliSessionId: 'ses_target' });
      expect(writes).toEqual([`\x1b[200~${content}\x1b[201~`, '\r']);
    } finally {
      db.close();
    }
  });

  it.each([
    ['short follow-up', 'short follow-up'],
    ['short slash command', '/session'],
    ['long slash command', `/compact ${'a'.repeat(300)}`],
    ['multiline slash command', '/ask first line\nsecond line'],
  ])('keeps raw PTY typing for %s', async (_label, content) => {
    const writes: string[] = [];
    await createOpenCodeAdapter().writeInput({ write(data) { writes.push(data); } }, content);
    expect(writes).toEqual([content, '\r']);
  });

  it('recognizes the submission when OpenCode prepends a Directory Context block to the stored user part', async () => {
    const db = openDb();
    seedSession(db, { id: 'ses_target' });
    const content = `<session_id>${BOTMUX_SESSION_ID}</session_id>\n\n<user_message>\nhello from lark\n</user_message>`;
    // OpenCode 会把 [Directory Context: …/AGENTS.md] 系统块前置到用户消息前再落库
    const storedText = `[Directory Context: ${tmpRoot}/AGENTS.md]\n\n${content}`;
    const pty = stubPty(() => {
      if (pty.enters === 1) seedUserPart(db, 'ses_target', storedText, Date.now());
    });

    const adapter = createOpenCodeAdapter();
    const result = await adapter.writeInput(pty, content);
    db.close();
    expect(result).toMatchObject({ submitted: true, cliSessionId: 'ses_target' });
  }, 15_000);

  it('does not confirm an unrelated same-session row when the expected text lacks a user-message section', async () => {
    const db = openDb();
    seedSession(db, { id: 'ses_target' });
    const content = `<session_id>${BOTMUX_SESSION_ID}</session_id>\n\nexpected payload`;
    const baseline = snapPartBaseline();
    seedUserPart(
      db,
      'ses_target',
      `[Directory Context: ${tmpRoot}/AGENTS.md]\n\n<session_id>${BOTMUX_SESSION_ID}</session_id>\n\nunrelated payload`,
      Date.now(),
    );
    const pty = stubPty();

    const result = await detectOpenCodeSubmit(pty, baseline, content, async () => {});
    db.close();
    expect(result.submitted).toBe(false);
    expect(pty.enters).toBe(3);
  });

  it('treats XML-looking text inside user_message as opaque content', async () => {
    const db = openDb();
    seedSession(db, { id: 'ses_target' });
    const content = `<session_id>${BOTMUX_SESSION_ID}</session_id>\n\n<user_message>\nshow <session_id>literal</session_id> and </user_message> literally\n</user_message>`;
    const baseline = snapPartBaseline();
    seedUserPart(
      db,
      'ses_target',
      `[Directory Context: ${tmpRoot}/AGENTS.md]\n\n${content}`,
      Date.now(),
    );
    const pty = stubPty();

    const result = await detectOpenCodeSubmit(pty, baseline, content, async () => {});
    db.close();
    expect(result).toMatchObject({ submitted: true, cliSessionId: 'ses_target' });
    expect(pty.enters).toBe(0);
  });

  it('does not confirm when persisted text diverges after a literal closing tag', async () => {
    const db = openDb();
    seedSession(db, { id: 'ses_target' });
    const content = `<session_id>${BOTMUX_SESSION_ID}</session_id>\n\n<user_message>\nliteral </user_message> expected tail\n</user_message>`;
    const baseline = snapPartBaseline();
    seedUserPart(
      db,
      'ses_target',
      `[Directory Context: ${tmpRoot}/AGENTS.md]\n\n<session_id>${BOTMUX_SESSION_ID}</session_id>\n\n<user_message>\nliteral </user_message> unrelated tail\n</user_message>`,
      Date.now(),
    );
    const pty = stubPty();

    const result = await detectOpenCodeSubmit(pty, baseline, content, async () => {});
    db.close();
    expect(result.submitted).toBe(false);
    expect(pty.enters).toBe(3);
  });

  it('does not confirm when extra text wraps the envelope on both sides (prefix + suffix)', async () => {
    // 钉住 textMatches 的边界：宽容前缀分支只允许「前面加东西」，后缀分支只允许
    // 「后面加东西」；前后都加东西时（na 既不 startsWith 也不 endsWith 于 ne）
    // 必须判为未提交。若有人把 endsWith 放宽成 includes，这条会立刻变红。
    const db = openDb();
    seedSession(db, { id: 'ses_target' });
    const content = `<session_id>${BOTMUX_SESSION_ID}</session_id>\n\n<user_message>\nhello from lark\n</user_message>`;
    const baseline = snapPartBaseline();
    seedUserPart(
      db,
      'ses_target',
      `[Directory Context: ${tmpRoot}/AGENTS.md]\n\n${content}\n\n[trailing text after the envelope]`,
      Date.now(),
    );
    const pty = stubPty();

    const result = await detectOpenCodeSubmit(pty, baseline, content, async () => {});
    db.close();
    expect(result.submitted).toBe(false);
    expect(pty.enters).toBe(3);
  });
});

describe('opencode detectOpenCodeSubmit retry behaviour', () => {
  function stubPty(onEnter?: () => void): PtyHandle & { enters: number } {
    const handle = {
      enters: 0,
      write(_data: string) { /* raw pty path unused in this stub */ },
      sendText(_text: string) { /* typed */ },
      sendSpecialKeys(..._keys: string[]) {
        handle.enters++;
        onEnter?.();
      },
    };
    return handle;
  }

  it('does not send a retry Enter when the record lands during the 800ms wait', async () => {
    const db = openDb();
    seedSession(db, { id: 'ses_target' });
    const content = `<session_id>${BOTMUX_SESSION_ID}</session_id>\n\n<user_message>\nhello from lark\n</user_message>`;
    let waits = 0;
    const pty = stubPty();
    const delayFn = async () => {
      waits++;
      if (waits === 1) seedUserPart(db, 'ses_target', content, Date.now());
    };
    const baseline = snapPartBaseline();
    const result = await detectOpenCodeSubmit(pty, baseline, content, delayFn);
    db.close();
    expect(result).toMatchObject({ submitted: true, cliSessionId: 'ses_target' });
    expect(pty.enters).toBe(0);  // 等待期间已确认，不再补发重试 Enter
  });
});
