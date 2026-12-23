import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { drainNcaTranscript } from '../src/services/nca-transcript.js';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** Build a rebuilt session.v2.jsonl: rebuild header + an OLD turn and a NEW
 *  turn carrying the identical user text. Returns the byte floor immediately
 *  before the NEW turn (the deterministic write-input live floor). */
function rebuiltLogWithSameInput(oldAgeMs: number) {
  const dir = mkdtempSync(join(tmpdir(), 'nca-v2-attrib-'));
  dirs.push(dir);
  const session = basename(dir);
  const file = join(dir, 'session.v2.jsonl');
  let seq = 0;
  const now = Date.now();
  const record = (type: string, data: object, opts: { marker?: boolean; group?: string; at: number }) => {
    seq += 1;
    return JSON.stringify({
      version: 2, seq, recorded_at: opts.at, session,
      id: opts.marker ? opts.group : `e-${seq}`,
      ...(opts.marker ? {} : { commit_group: opts.group }),
      event: { type, data },
    }) + '\n';
  };
  const group = (gid: string, events: Array<[string, object]>, at: number) => {
    const first = seq + 1;
    const rows = events.map(([type, data]) => record(type, data, { group: gid, at })).join('');
    const marker = record('commit/group', { first_seq: first, count: events.length }, { marker: true, group: gid, at });
    return rows + marker;
  };
  const text = '同一个问题';
  const turn = (gid: string, turnId: string, answer: string, at: number) =>
    group(`${gid}-u`, [
      ['message/added', { surface: { type: 'main' }, message: { id: `${gid}-m`, role: 'user',
        source: { kind: 'user', form: 'text' }, content: [{ type: 'text', text }] } }],
      ['input/admitted', { message: `${gid}-m` }],
    ], at)
    + group(`${gid}-ts`, [['turn/start', { turn: turnId }]], at)
    + group(`${gid}-att`, [['attempt/end', { scope: { turn: turnId }, attempt: `${gid}-a`, status: 'completed',
      output: [{ role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: answer }] }] }]], at)
    + group(`${gid}-acc`, [['attempt/accepted', { attempt: `${gid}-a` }]], at)
    + group(`${gid}-end`, [['turn/end', { turn: turnId, status: 'completed' }]], at);

  const header = group('gH', [['session/created', {}], ['legacy/rebuilt', {}]], now - 120_000);
  const oldTurn = turn('old', 'T-old', 'OLD ANSWER', now - oldAgeMs);
  const beforeNew = Buffer.byteLength(header + oldTurn, 'utf8');
  const newTurn = turn('new', 'T-new', 'NEW ANSWER', now);
  writeFileSync(file, header + oldTurn + newTurn);
  return { file, text, floor: beforeNew };
}

function deliver(file: string, floor: number, text: string) {
  const drained = drainNcaTranscript(file, floor);
  const queue = new CodexBridgeQueue(() => Date.now());
  queue.mark('live-turn', text, Date.now());
  queue.ingest(drained.events);
  return queue.drainEmittable();
}

describe('NCA rebuilt v2 attribution floor', () => {
  it('from the write floor delivers only the new turn even when old/new input is identical', () => {
    const { file, text, floor } = rebuiltLogWithSameInput(2_000);
    const users = drainNcaTranscript(file, 0).events.filter(event => event.kind === 'user');
    expect(users).toHaveLength(2);
    expect(users[1]?.transcriptFloorOffset).toBe(floor);
    const ready = deliver(file, floor, text);
    expect(ready).toHaveLength(1);
    expect(ready[0]?.finalText).toBe('NEW ANSWER');
    expect(ready[0]?.sourceTurnId).toBe('T-new');
  });

  it('positive control: attaching from byte 0 replays the old turn and miscloses the live turn', () => {
    const { file, text } = rebuiltLogWithSameInput(2_000);
    const ready = deliver(file, 0, text);
    // Without the floor the rebuilt history is replayed and the stale same-text
    // turn wins the fingerprint attribution. This pins why the floor is needed.
    expect(ready.some(t => t.finalText === 'OLD ANSWER' && t.sourceTurnId === 'T-old')).toBe(true);
  });
});
