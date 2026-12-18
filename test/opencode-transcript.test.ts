import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import { currentOpenCodeOffset, drainOpenCodeSession } from '../src/services/opencode-transcript.js';

it('skips history and compaction, waits for the matching answer and drains it once', () => {
  const root = mkdtempSync(join(tmpdir(), 'oc-transcript-'));
  const source = { sessionId: 'ses_main', dbPath: join(root, 'opencode.db') };
  const db = openDatabaseSyncOrThrow(source.dbPath);
  try {
    db.exec(`CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part (id TEXT, session_id TEXT, message_id TEXT, data TEXT);`);
    const message = db.prepare("INSERT INTO message VALUES (?, 'ses_main', 100, ?)");
    const part = db.prepare("INSERT INTO part VALUES (?, 'ses_main', ?, ?)");
    const user = JSON.stringify({ role: 'user' });
    const answer = { role: 'assistant', parentID: 'u', finish: 'stop', time: { completed: 101 } };
    message.run('old', user);
    part.run('p0', 'old', JSON.stringify({ type: 'text', text: 'same' }));
    const offset = currentOpenCodeOffset(source);
    message.run('compact', user);
    part.run('c', 'compact', JSON.stringify({ type: 'compaction' }));
    message.run('u', user);
    expect(drainOpenCodeSession(source, offset)).toEqual({ events: [], newOffset: offset });
    part.run('p1', 'u', JSON.stringify({ type: 'text', text: 'same' }));
    message.run('stale', JSON.stringify({ ...answer, parentID: 'old' }));
    part.run('p2', 'stale', JSON.stringify({ type: 'text', text: 'stale' }));
    message.run('tool', JSON.stringify({ ...answer, finish: 'tool-calls' }));
    part.run('p3', 'tool', JSON.stringify({ type: 'text', text: 'working' }));
    message.run('a', JSON.stringify(answer));
    expect(drainOpenCodeSession(source, offset)).toMatchObject({ events: [{ kind: 'user' }], newOffset: offset });
    part.run('p5', 'a', JSON.stringify({ type: 'text', text: 'B' }));
    part.run('p4', 'a', JSON.stringify({ type: 'text', text: 'A' }));
    const result = drainOpenCodeSession(source, offset);
    expect(result.events).toMatchObject([
      { kind: 'user', sourceMessageId: 'u' },
      { kind: 'assistant_final', text: 'AB', terminalStatus: 'completed' },
    ]);
    expect(drainOpenCodeSession(source, result.newOffset).events).toEqual([]);
    message.run('next', user);
    part.run('p6', 'next', JSON.stringify({ type: 'text', text: 'cancel' }));
    message.run('aborted', JSON.stringify({ role: 'assistant', parentID: 'next', error: { name: 'MessageAbortedError' } }));
    expect(drainOpenCodeSession(source, result.newOffset).events.at(-1)).toMatchObject({
      kind: 'assistant_final', terminalStatus: 'ambiguous', text: '',
    });
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it('isolates an unreadable row or part instead of dropping the whole batch', () => {
  const root = mkdtempSync(join(tmpdir(), 'oc-transcript-corrupt-'));
  const source = { sessionId: 'ses_corrupt', dbPath: join(root, 'opencode.db') };
  const db = openDatabaseSyncOrThrow(source.dbPath);
  try {
    db.exec(`CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part (id TEXT, session_id TEXT, message_id TEXT, data TEXT);`);
    const message = db.prepare("INSERT INTO message VALUES (?, 'ses_corrupt', ?, ?)");
    const part = db.prepare("INSERT INTO part VALUES (?, 'ses_corrupt', ?, ?)");
    const user = JSON.stringify({ role: 'user' });
    const answer = { role: 'assistant', parentID: 'u', finish: 'stop', time: { completed: 101 } };

    message.run('u', 100, user);
    part.run('pu', 'u', JSON.stringify({ type: 'text', text: 'hello' }));
    message.run('a', 101, JSON.stringify(answer));
    part.run('pa', 'a', JSON.stringify({ type: 'text', text: 'good answer' }));
    // A permanently corrupt row after the good final must not discard it.
    message.run('broken', 102, '{not-json');

    const first = drainOpenCodeSession(source, -1);
    expect(first.events).toMatchObject([
      { kind: 'user', sourceMessageId: 'u' },
      { kind: 'assistant_final', text: 'good answer', terminalStatus: 'completed' },
    ]);

    // A corrupt part on a later answer must NOT be confirmed as a truncated
    // completed reply: the readable "kept" text stays pending and the cursor
    // does not advance past that message.
    message.run('u2', 110, user);
    part.run('pu2', 'u2', JSON.stringify({ type: 'text', text: 'again' }));
    message.run('a2', 111, JSON.stringify({ ...answer, parentID: 'u2' }));
    part.run('pa2-bad', 'a2', '{broken-part');
    part.run('pa2-ok', 'a2', JSON.stringify({ type: 'text', text: 'kept' }));
    const second = drainOpenCodeSession(source, first.newOffset);
    expect(second.events.some(e => e.kind === 'assistant_final')).toBe(false);
    expect(second.newOffset).toBe(first.newOffset);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
