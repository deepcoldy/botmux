import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
});
