import { appendFileSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { drainNcaTranscript } from '../src/services/nca-transcript.js';
import { hasRebuiltHeader } from '../src/services/nca-session-v2.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'v2-bridge-'));
  dirs.push(dir);
  const session = basename(dir), file = join(dir, 'session.v2.jsonl');
  let seq = 0;
  function group(...events: [string, object][]) {
    const first = seq + 1, id = `g-${first}`;
    const record = (type: string, data: object, marker = false) => JSON.stringify({
      version: 2, seq: ++seq, recorded_at: 123, session, id: marker ? id : `e-${seq}`,
      ...(!marker && { commit_group: id }), event: { type, data },
    }) + '\n';
    const rows = events.map(([type, data]) => record(type, data)).join('');
    const marker = record('commit/group', { first_seq: first, count: events.length }, true);
    return { rows, marker, all: rows + marker };
  }
  const attempt = (id: string, text: string, tools = false) => group(['attempt/end', {
    scope: { turn: 'T', step: 's' }, attempt: id, status: 'completed', output: [{ role: 'assistant', source: { kind: 'model' },
      content: [{ type: 'text', text }, tools ? { type: 'tool-call' } : { type: 'reasoning', reasoning: 'private' }] }],
  }]);
  return { file, session, group, attempt };
}

describe('v2 session bridge', () => {
  it('matches admitted input and publishes only the accepted UTF-8 suffix at the committed terminal', () => {
    const { file, group, attempt } = fixture();
    const admission = group(['message/added', { surface: { type: 'main' }, message: { id: 'm', role: 'user',
      source: { kind: 'user', form: 'text' }, content: [{ type: 'text', text: '问' }] } }], ['input/admitted', { message: 'm' }]);
    writeFileSync(file, admission.rows);
    const pending = drainNcaTranscript(file, 0);
    expect(pending.events).toEqual([]);
    appendFileSync(file, admission.marker + group(['turn/start', { turn: 'T' }]).all + attempt('a', '工具', true).all
      + group(['attempt/accepted', { attempt: 'a' }]).all + attempt('b', '前缀答复').all);
    const half = drainNcaTranscript(file, pending.newOffset, pending.state);
    expect(half.events.map(e => [e.kind, e.text])).toEqual([['user', '问'], ['turn_bind', '']]);
    const acceptance = group(['attempt/accepted', { attempt: 'b', text_from: 6 }]);
    const end = group(['turn/end', { turn: 'T', status: 'completed' }]);
    appendFileSync(file, acceptance.all + end.rows);
    const preEnd = drainNcaTranscript(file, half.newOffset, half.state);
    expect(preEnd.events).toEqual([]);
    appendFileSync(file, end.marker);
    const final = drainNcaTranscript(file, preEnd.newOffset, preEnd.state);
    expect(final.events).toMatchObject([{ kind: 'assistant_final', text: '答复', sourceTurnId: 'T' }]);
    expect(drainNcaTranscript(file, final.newOffset, final.state).events).toEqual([]);
  });

  it.each(['failed', 'interrupted'])('does not publish an accepted body when the turn ends %s', status => {
    const { file, group, attempt } = fixture();
    writeFileSync(file, group(['turn/start', { turn: 'T' }]).all + attempt('a', 'partial').all
      + group(['attempt/accepted', { attempt: 'a' }]).all + group(['turn/end', { turn: 'T', status }]).all);
    expect(drainNcaTranscript(file, 0).events.at(-1)).toMatchObject({ kind: 'assistant_final', text: '',
      terminalStatus: status === 'failed' ? 'failed' : 'ambiguous' });
  });

  it('requires a matching committed creation header before selecting a rebuilt log', () => {
    const { file, session, group } = fixture();
    const head = group(['session/created', {}], ['legacy/rebuilt', {}]);
    writeFileSync(file, head.rows);
    expect(hasRebuiltHeader(file, session)).toBe(false);
    writeFileSync(file, head.rows + head.marker.replace('"count":2', '"count":1'));
    expect(hasRebuiltHeader(file, session)).toBe(false);
    writeFileSync(file, head.all);
    expect(hasRebuiltHeader(file, session)).toBe(true);
    expect(hasRebuiltHeader(file, 'other')).toBe(false);
  });

  it('discards a group whose sequence is discontinuous instead of publishing its records', () => {
    const { file, group } = fixture();
    const g = group(['turn/start', { turn: 'T' }], ['turn/end', { turn: 'T', status: 'completed' }]);
    const rows = g.rows.split('\n').filter(Boolean);
    const second = JSON.parse(rows[1]);
    second.seq += 5;
    writeFileSync(file, `${rows[0]}\n${JSON.stringify(second)}\n${g.marker}`);
    const result = drainNcaTranscript(file, 0);
    expect(result.events).toEqual([]);
    // The malformed group is consumed, so the next drain cannot spin on it.
    expect(result.newOffset).toBeGreaterThan(0);
  });

  it('re-reads a group the writer truncates and rewrites after an open drain', () => {
    const { file, group } = fixture();
    const open = group(['turn/start', { turn: 'T' }]);
    writeFileSync(file, open.rows);
    const pending = drainNcaTranscript(file, 0);
    expect(pending.events).toEqual([]);
    expect(pending.newOffset).toBe(0);
    truncateSync(file, 0);
    writeFileSync(file, open.all);
    const committed = drainNcaTranscript(file, pending.newOffset, pending.state);
    expect(committed.events.filter(e => e.kind === 'turn_bind')).toHaveLength(1);
    expect(drainNcaTranscript(file, committed.newOffset, committed.state).events).toEqual([]);
  });

  it('drops a suffix whose text_from lands inside a UTF-8 sequence instead of emitting replacement bytes', () => {
    const { file, group, attempt } = fixture();
    // '前缀答复' is 12 bytes; offset 7 is the continuation byte 0xAD of '答'.
    writeFileSync(file, group(['turn/start', { turn: 'T' }]).all
      + attempt('a', '前缀答复').all
      + group(['attempt/accepted', { attempt: 'a', text_from: 7 }]).all
      + group(['turn/end', { turn: 'T', status: 'completed' }]).all);
    const final = drainNcaTranscript(file, 0).events.at(-1);
    expect(final).toMatchObject({ kind: 'assistant_final', text: '' });
  });

  it('does not block or accept a rebuilt header path swapped to a FIFO', () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-bridge-fifo-'));
    dirs.push(dir);
    const fifo = join(dir, 'session.v2.jsonl');
    try {
      execFileSync('mkfifo', [fifo]);
    } catch {
      return; // mkfifo unavailable on this platform; the regular-file path is covered elsewhere
    }
    expect(hasRebuiltHeader(fifo, basename(dir))).toBe(false);
  });
});
