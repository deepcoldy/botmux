import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { currentOpenCode2Offset, drainOpenCode2Session, type OpenCode2TranscriptSource } from '../src/services/opencode2-transcript.js';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';

let root: string;
let db: DatabaseSync;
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
  db = new DatabaseSync(source.dbPath);
  db.exec('CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT)');
});
afterEach(() => { db.close(); rmSync(root, { recursive: true, force: true }); });

describe('OpenCode 2 authoritative turn completion', () => {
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
});
