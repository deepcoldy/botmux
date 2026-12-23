import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from '../src/services/sqlite-compat.js';
import { currentOpenCode2Offset, drainOpenCode2Session, type OpenCode2TranscriptSource } from '../src/services/opencode2-transcript.js';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';

let root: string;
let db: DatabaseSyncLike;
let source: OpenCode2TranscriptSource;
const now = 1_800_000_000_000;
const prompt = 'unique input';
function row(seq: number, type: string, data: object, sid = 'ses_own'): void {
  db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?)')
    .run(`${sid}-${seq}`, sid, type, seq, now + seq, JSON.stringify(data));
}
function user(seq = 1, text = prompt): void { row(seq, 'user', { text }); }
function answer(seq = 2, text = 'final answer', finish = 'stop'): void {
  row(seq, 'assistant', { finish, time: { created: now + seq, completed: now + seq + 1 }, content: [{ type: 'text', text }] });
}
function idle(seq = 3, outcome = 'succeeded'): void { row(seq, 'idle', { outcome }); }

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'oc2-transcript-'));
  source = { dbPath: join(root, 'opencode.db'), sessionId: 'ses_own' };
  db = openDatabaseSyncOrThrow(source.dbPath);
  db.exec('CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT)');
});
afterEach(() => {
  try { db.close(); } catch { /* ignore */ }
  rmSync(root, { recursive: true, force: true });
});

describe('OpenCode 2 authoritative turn completion', () => {
  it('reads ordered OpenCode 2.5.1 parts for the final message only, after its tool completes', () => {
    db.exec('CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, data TEXT)');
    user();
    row(2, 'assistant', { finish: 'tool-calls', time: { completed: now }, content: [] });
    row(3, 'assistant', { finish: 'stop', time: { completed: now }, content: [] });
    idle(4);
    const insert = db.prepare('INSERT INTO session_part VALUES (?, ?, ?, ?, ?)');
    insert.run('ses_own-2', 'ses_own', 0, 'text', JSON.stringify({ type: 'text', text: 'preamble' }));
    insert.run('ses_own-2', 'ses_own', 1, 'tool', JSON.stringify({ type: 'tool', state: { status: 'running' } }));
    insert.run('ses_own-3', 'ses_own', 2, 'text', JSON.stringify({ type: 'text', text: 'answer' }));
    insert.run('ses_own-3', 'ses_own', 0, 'reasoning', JSON.stringify({ type: 'reasoning', text: 'private' }));
    insert.run('ses_own-3', 'ses_own', 1, 'text', JSON.stringify({ type: 'text', text: 'final ' }));
    expect(drainOpenCode2Session(source, -1).newOffset).toBe(-1);
    db.prepare("UPDATE session_part SET data=? WHERE type='tool'").run(JSON.stringify({ type: 'tool', state: { status: 'completed' } }));
    const updateLast = db.prepare("UPDATE session_part SET data=? WHERE message_id='ses_own-3' AND ordinal=2");
    updateLast.run('null');
    expect(drainOpenCode2Session(source, -1)).toEqual({ events: [], newOffset: -1 });
    updateLast.run(JSON.stringify({ type: 'text', text: 'answer' }));
    const result = drainOpenCode2Session(source, -1);
    expect(result.events.map(event => event.text)).toEqual([prompt, 'final answer']);
    expect(result.newOffset).toBe(4);
    expect(drainOpenCode2Session(source, result.newOffset).events).toEqual([]);
  });

  it('reads parts when content is null (not only an empty array)', () => {
    db.exec('CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, data TEXT)');
    user();
    row(2, 'assistant', { finish: 'stop', time: { completed: now }, content: null });
    idle(3);
    db.prepare('INSERT INTO session_part VALUES (?, ?, ?, ?, ?)')
      .run('ses_own-2', 'ses_own', 0, 'text', JSON.stringify({ type: 'text', text: 'from parts' }));
    const result = drainOpenCode2Session(source, -1);
    expect(result.events.map(event => event.text)).toEqual([prompt, 'from parts']);
    expect(result.newOffset).toBe(3);
  });

  it('reads parts when content is an empty string (not only an empty array)', () => {
    db.exec('CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, data TEXT)');
    user();
    row(2, 'assistant', { finish: 'stop', time: { completed: now }, content: '' });
    idle(3);
    db.prepare('INSERT INTO session_part VALUES (?, ?, ?, ?, ?)')
      .run('ses_own-2', 'ses_own', 0, 'text', JSON.stringify({ type: 'text', text: 'from empty-string row' }));
    const result = drainOpenCode2Session(source, -1);
    expect(result.events.map(event => event.text)).toEqual([prompt, 'from empty-string row']);
    expect(result.newOffset).toBe(3);
  });

  it('does not let unrelated session_part schema drift block a complete inline reply', () => {
    // Table exists but is missing columns; the assistant reply already has full inline content,
    // so the part table must never be queried and the reply must settle normally.
    db.exec('CREATE TABLE session_part (message_id TEXT)');
    user();
    answer(2, 'complete inline answer');
    idle(3);
    const result = drainOpenCode2Session(source, -1);
    expect(result.events.at(-1)).toMatchObject({ kind: 'assistant_final', text: 'complete inline answer' });
    expect(result.newOffset).toBe(3);
  });

  it('keeps the cursor and never confirms an empty success when session_part schema drifts', () => {
    // Table exists but lacks the columns the reader expects (cross-version drift).
    // The empty inline content must not be promoted to a completed empty reply,
    // otherwise the unreadable parts are permanently lost.
    db.exec('CREATE TABLE session_part (message_id TEXT)');
    user();
    row(2, 'assistant', { finish: 'stop', time: { completed: now }, content: [] });
    idle(3);
    const result = drainOpenCode2Session(source, -1);
    expect(result).toEqual({ events: [], newOffset: -1 });
    // Retry stays blocked until the schema/DB heals; it must not advance.
    expect(drainOpenCode2Session(source, -1).newOffset).toBe(-1);
  });

  it('does not settle on a completed tool-step preamble or a quiet long tool', () => {
    user(); answer(2, 'I will run a command', 'tool-calls');
    const result = drainOpenCode2Session(source, -1);
    expect(result.events.map(e => e.kind)).toEqual(['user']);
    expect(result.newOffset).toBe(-1);
  });
  it('rereads a mutable final row and only emits after persisted idle', () => {
    user(); row(2, 'assistant', { content: [{ type: 'text', text: 'half' }] });
    const first = drainOpenCode2Session(source, -1);
    expect(first.events.map(e => e.kind)).toEqual(['user']);
    db.prepare('UPDATE session_message SET data=? WHERE id=?').run(JSON.stringify({ finish: 'stop', time: { completed: now + 3 }, content: [{ type: 'text', text: 'whole answer' }] }), 'ses_own-2');
    expect(drainOpenCode2Session(source, first.newOffset).events).toHaveLength(1);
    idle();
    const done = drainOpenCode2Session(source, first.newOffset);
    expect(done.events.at(-1)).toMatchObject({ kind: 'assistant_final', text: 'whole answer', terminalStatus: 'completed' });
    expect(done.newOffset).toBe(3);
    expect(drainOpenCode2Session(source, done.newOffset).events).toEqual([]);
  });
  it('attributes duplicate polls to one exact pending input and emits once', () => {
    user(); answer(); idle();
    const queue = new CodexBridgeQueue();
    queue.mark('turn-1', prompt, now);
    const result = drainOpenCode2Session(source, -1);
    queue.ingest(result.events); queue.ingest(result.events);
    expect(queue.drainEmittable()).toMatchObject([{ turnId: 'turn-1', finalText: 'final answer' }]);
    expect(queue.drainEmittable()).toEqual([]);
  });
  it('baselines resume history and cannot harvest another session', () => {
    user(); answer(); idle();
    const baseline = currentOpenCode2Offset(source);
    row(9, 'user', { text: prompt }, 'ses_foreign');
    row(10, 'assistant', { finish: 'stop', time: { completed: now }, content: [{ type: 'text', text: 'foreign' }] }, 'ses_foreign');
    row(11, 'idle', { outcome: 'succeeded' }, 'ses_foreign');
    expect(drainOpenCode2Session(source, baseline).events).toEqual([]);
    user(4, 'new input'); answer(5, 'new final'); idle(6);
    expect(drainOpenCode2Session(source, baseline).events.map(e => e.text)).toEqual(['new input', 'new final']);
  });
  it.each(['failed', 'interrupted'])('settles %s explicitly without promoting preamble text', outcome => {
    user(); answer(2, 'not a success', 'tool-calls'); idle(3, outcome);
    expect(drainOpenCode2Session(source, -1).events.at(-1)).toMatchObject({ kind: 'assistant_final', text: '', terminalStatus: outcome === 'failed' ? 'failed' : 'ambiguous' });
  });
  it('does not accept inconsistent success with an unfinished tool', () => {
    user(); row(2, 'assistant', { finish: 'stop', time: { completed: now }, content: [{ type: 'tool', state: { status: 'running' } }] }); idle();
    const result = drainOpenCode2Session(source, -1);
    expect(result.events.map(e => e.kind)).toEqual(['user']);
    expect(result.newOffset).toBe(-1);
  });
  it('preserves an explicit silence sentinel for the existing terminal contract', () => {
    user(); answer(2, 'BOTMUX_NOTHING_TO_SEND'); idle();
    expect(drainOpenCode2Session(source, -1).events.at(-1)?.text).toBe('BOTMUX_NOTHING_TO_SEND');
  });
  it('fails closed on malformed persisted data instead of acknowledging output', () => {
    user(); answer(); idle();
    db.prepare('UPDATE session_message SET data=? WHERE id=?').run('not json', 'ses_own-2');
    expect(drainOpenCode2Session(source, -1)).toEqual({ events: [], newOffset: -1 });
  });
  it('fails closed on non-object JSON payloads', () => {
    user(); answer(); idle();
    db.prepare('UPDATE session_message SET data=? WHERE id=?').run('null', 'ses_own-2');
    expect(drainOpenCode2Session(source, -1)).toEqual({ events: [], newOffset: -1 });
  });
  it('advances past a pre-baseline idle after mid-turn worker restart so later turns still drain', () => {
    user(1, 'in-flight before restart');
    row(2, 'assistant', { content: [{ type: 'text', text: 'partial' }] });
    const baseline = currentOpenCode2Offset(source);
    expect(baseline).toBe(2);
    // 原回合在重启后原地写完 assistant 并追加 idle：游标在 2，看不到 user(1)。
    db.prepare('UPDATE session_message SET data=? WHERE id=?')
      .run(JSON.stringify({ finish: 'stop', time: { completed: now + 3 }, content: [{ type: 'text', text: 'done' }] }), 'ses_own-2');
    idle(3, 'succeeded');
    const afterRestartIdle = drainOpenCode2Session(source, baseline);
    expect(afterRestartIdle).toEqual({ events: [], newOffset: 3 });
    // 后续新回合必须继续正常采集，不能被前一条基线外 idle 永久卡住。
    user(4, 'next prompt');
    answer(5, 'next answer');
    idle(6, 'succeeded');
    const nextTurn = drainOpenCode2Session(source, afterRestartIdle.newOffset);
    expect(nextTurn.events.map(e => e.text)).toEqual(['next prompt', 'next answer']);
    expect(nextTurn.newOffset).toBe(6);
  });
  it('keeps runningTool sticky across multiple assistant rows in the same turn', () => {
    user(1);
    row(2, 'assistant', { content: [{ type: 'tool', state: { status: 'running' } }] });
    answer(3, 'premature final');
    idle(4, 'succeeded');
    const result = drainOpenCode2Session(source, -1);
    expect(result.events.map(e => e.kind)).toEqual(['user']);
    expect(result.newOffset).toBe(-1);
  });
  it('clears earlier final text when a later assistant row in the same turn is non-terminal', () => {
    user(1);
    answer(2, 'stale step text', 'stop');
    answer(3, 'continuing with tool', 'tool-calls');
    idle(4, 'succeeded');
    const result = drainOpenCode2Session(source, -1);
    expect(result.events.map(e => e.kind)).toEqual(['user']);
    expect(result.newOffset).toBe(-1);
  });
  it('baselines resume history against adjacent duplicate prompts', () => {
    const botmuxSessionId = '11111111-2222-4333-8444-555555556666';
    const repeatedPrompt = `<session_id>${botmuxSessionId}</session_id>\n\n继续`;
    const priorTs = now - 4_000;
    db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?)')
      .run('ses_r2_resume-1', 'ses_r2_resume', 'user', 1, priorTs, JSON.stringify({ text: repeatedPrompt, time: { created: priorTs } }));
    db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?)')
      .run('ses_r2_resume-2', 'ses_r2_resume', 'assistant', 2, priorTs + 100, JSON.stringify({ finish: 'stop', time: { created: priorTs + 100, completed: priorTs + 200 }, content: [{ type: 'text', text: 'OLD ANSWER' }] }));
    db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?)')
      .run('ses_r2_resume-3', 'ses_r2_resume', 'idle', 3, priorTs + 300, JSON.stringify({ outcome: 'succeeded' }));

    const resumedSource: OpenCode2TranscriptSource = { dbPath: source.dbPath, sessionId: 'ses_r2_resume' };
    const baseline = currentOpenCode2Offset(resumedSource);
    expect(baseline).toBe(3);

    const queue = new CodexBridgeQueue();
    queue.mark('turn-new', repeatedPrompt, now);
    const beforeNew = drainOpenCode2Session(resumedSource, baseline);
    queue.ingest(beforeNew.events);
    expect(queue.drainEmittable()).toEqual([]);

    db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?)')
      .run('ses_r2_resume-4', 'ses_r2_resume', 'user', 4, now + 10, JSON.stringify({ text: repeatedPrompt, time: { created: now + 10 } }));
    db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?)')
      .run('ses_r2_resume-5', 'ses_r2_resume', 'assistant', 5, now + 20, JSON.stringify({ finish: 'stop', time: { created: now + 20, completed: now + 30 }, content: [{ type: 'text', text: 'NEW ANSWER' }] }));
    db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?)')
      .run('ses_r2_resume-6', 'ses_r2_resume', 'idle', 6, now + 40, JSON.stringify({ outcome: 'succeeded' }));

    const afterNew = drainOpenCode2Session(resumedSource, beforeNew.newOffset);
    queue.ingest(afterNew.events);
    expect(queue.drainEmittable()).toMatchObject([{ turnId: 'turn-new', finalText: 'NEW ANSWER' }]);
    expect(afterNew.newOffset).toBe(6);

    // 危害对照：若 worker 到新输入落库后才以 -1 attach，同一 pending mark 会被 4 秒前的旧回合结算。
    const replayQueue = new CodexBridgeQueue();
    replayQueue.mark('turn-unbounded', repeatedPrompt, now);
    replayQueue.ingest(drainOpenCode2Session(resumedSource, -1).events);
    expect(replayQueue.drainEmittable()).toMatchObject([{ turnId: 'turn-unbounded', finalText: 'OLD ANSWER' }]);
  });
});
