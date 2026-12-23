import { basename, dirname } from 'node:path';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import type { CodexBridgeEvent } from './codex-transcript.js';
import { scanJsonlFromOffset } from './jsonl-cursor.js';

interface RecordV2 {
  version: number; session: string; recorded_at: number; seq: number; id: string; commit_group?: string;
  event: { type: string; data: Data };
}
type Data = Record<string, unknown>;
function object(x: unknown): Data { return x && typeof x === 'object' ? x as Data : {}; }
function record(line: string, session: string): RecordV2 | undefined {
  try {
    const r = JSON.parse(line);
    if (r?.version === 2 && r.session === session && Number.isSafeInteger(r.seq) && r.seq > 0
      && typeof r.id === 'string' && Number.isFinite(r.recorded_at) && typeof r.event?.type === 'string'
      && r.event.data && typeof r.event.data === 'object') return r;
  } catch { /* incomplete/invalid records are not evidence of delivery */ }
  return undefined;
}
function commits(r: RecordV2 | undefined, group: string, first: number, count: number): boolean {
  return !!r && r.event.type === 'commit/group' && r.commit_group == null && r.id === group && r.seq === first + count
    && r.event.data.first_seq === first && r.event.data.count === count;
}

/** Coexisting logs are only unambiguous after the rebuilt creation header commits. */
export function hasRebuiltHeader(path: string, session: string): boolean {
  let fd: number | undefined;
  try {
    // Match scanJsonlFromOffset: O_NONBLOCK + fstat so a transcript path swapped
    // to a FIFO/device cannot block the bridge tick or be read as a regular log.
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    if (!fstatSync(fd).isFile()) return false;
    const buf = Buffer.alloc(64 * 1024);
    const lines = buf.toString('utf8', 0, readSync(fd, buf, 0, buf.length, 0)).split('\n');
    if (lines.length < 4) return false;
    const [a, b, marker] = lines.slice(0, 3).map(line => record(line, session));
    return a?.seq === 1 && a.event.type === 'session/created' && typeof a.commit_group === 'string'
      && b?.seq === 2 && b.commit_group === a.commit_group && b.event.type === 'legacy/rebuilt'
      && commits(marker, a.commit_group, 1, 2);
  } catch { return false; } finally { if (fd !== undefined) closeSync(fd); }
}

export interface V2State {
  turn?: string;
  attempt?: { id: string; text: string };
  accepted?: string;
}

/** Project candidate records privately; publish the new state/cursor together only at the marker. */
export function drainV2(path: string, offset: number, previous?: V2State) {
  const session = basename(dirname(path));
  let state = previous ?? {};
  const events: CodexBridgeEvent[] = [];
  let group: { id: string; first: number; start: number; count: number; state: V2State;
    events: CodexBridgeEvent[]; user?: { id: string; text: string } } | undefined;
  const cursor = scanJsonlFromOffset(path, offset, { onLine(line, pos) {
    const r = record(line, session);
    if (!r) { group = undefined; return; }
    if (r.event.type === 'commit/group') {
      if (group && commits(r, group.id, group.first, group.count)) {
        state = group.state;
        events.push(...group.events);
      }
      group = undefined;
      return;
    }
    if (typeof r.commit_group !== 'string') { group = undefined; return; }
    if (group?.id !== r.commit_group) group = { id: r.commit_group, first: r.seq, start: pos, count: 0, state: { ...state }, events: [] };
    if (r.seq !== group.first + group.count || ++group.count > 4096) { group = undefined; return; }
    const d = r.event.data;
    const s = group.state;
    const base = { uuid: `${path}:${pos}`, timestampMs: r.recorded_at, sourceSessionId: session };
    switch (r.event.type) {
      case 'message/added': {
        const m = object(d.message), source = object(m.source);
        if (object(d.surface).type === 'main' && m.role === 'user' && source.kind === 'user' && source.form === 'text'
          && typeof m.id === 'string' && Array.isArray(m.content) && object(m.content[0]).type === 'text') {
          const text = object(m.content[0]).text;
          if (typeof text === 'string') group.user = { id: m.id, text };
        }
        break;
      }
      case 'input/admitted':
        if (group.user && d.message === group.user.id && group.user.text.trim()) {
          group.events.push({ ...base, kind: 'user', text: group.user.text, transcriptFloorOffset: group.start });
          delete group.user;
        }
        break;
      case 'turn/start':
        if (typeof d.turn === 'string') {
          group.state = { turn: d.turn };
          group.events.push({ ...base, kind: 'turn_bind', text: '', sourceTurnId: d.turn });
        }
        break;
      case 'attempt/end': {
        if (!s.turn || object(d.scope).turn !== s.turn || typeof d.attempt !== 'string' || d.status !== 'completed') break;
        const m = object(Array.isArray(d.output) && d.output[0]);
        const blocks = Array.isArray(m.content) ? m.content.map(object) : [];
        const text = blocks[0]?.text;
        s.attempt = { id: d.attempt, text: m.role === 'assistant' && object(m.source).kind === 'model'
          && blocks[0]?.type === 'text' && typeof text === 'string' && !blocks.some(b => b.type === 'tool-call') ? text : '' };
        break;
      }
      case 'attempt/accepted': {
        const attempt = s.attempt;
        s.accepted = '';
        if (!attempt || d.attempt !== attempt.id) break;
        if (d.text_from == null) s.accepted = attempt.text;
        else if (typeof d.text_from === 'number' && Number.isSafeInteger(d.text_from) && d.text_from >= 0) {
          const bytes = Buffer.from(attempt.text);
          if (d.text_from <= bytes.length && (bytes[d.text_from] & 0xc0) !== 0x80) s.accepted = bytes.toString('utf8', d.text_from);
        }
        break;
      }
      case 'turn/end': {
        if (typeof d.turn !== 'string' || (s.turn && d.turn !== s.turn)) break;
        const completed = d.status === 'completed';
        const failed = d.status === 'failed';
        group.events.push({ ...base, kind: 'assistant_final', sourceTurnId: d.turn,
          text: completed && s.turn === d.turn ? s.accepted ?? '' : '',
          ...(!completed && { terminalStatus: failed ? 'failed' : 'ambiguous', terminalErrorCode: failed ? 'nca_turn_failed' : 'nca_turn_aborted' }) });
        group.state = {};
        break;
      }
    }
  } });
  // A writer may truncate and rewrite an uncommitted group after recovery.
  // Re-read it, rather than carrying candidate bytes across drains.
  return { newOffset: group?.start ?? cursor?.newOffset ?? offset, pendingTail: cursor?.pendingTail ?? '', state, events };
}
