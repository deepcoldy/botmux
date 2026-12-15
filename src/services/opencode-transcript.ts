import { withDb } from '../adapters/cli/opencode.js';
import type { CodexBridgeEvent } from './codex-transcript.js';
import type { OpenCode2TranscriptSource } from './opencode2-transcript.js';

export function currentOpenCodeOffset(source: OpenCode2TranscriptSource): number {
  return withDb(db => db.prepare('SELECT MAX(rowid) AS seq FROM message WHERE session_id = ?')
    .get(source.sessionId)?.seq, source.dbPath) ?? -1;
}

// V1 updates assistant messages in place and never writes a V2 idle row.
// Keep the user row visible until its own final answer has been committed.
export function drainOpenCodeSession(source: OpenCode2TranscriptSource, offset: number) {
  return withDb(db => {
    const messages = db.prepare(
      'SELECT rowid AS seq, id, time_created, data FROM message WHERE session_id = ? AND rowid > ? ORDER BY rowid',
    ).all(source.sessionId, offset);
    const parts = db.prepare('SELECT data FROM part WHERE session_id = ? AND message_id = ? ORDER BY id');
    const events: CodexBridgeEvent[] = [];
    let newOffset = offset;
    let userId: string | undefined;
    for (const row of messages) {
      const data = JSON.parse(row.data);
      const base = {
        uuid: `${source.dbPath}#${source.sessionId}:${row.id}`,
        timestampMs: row.time_created,
        sourceSessionId: source.sessionId,
      };
      const content = parts.all(source.sessionId, row.id).map(part => JSON.parse(part.data));
      const text = content.filter(part => part.type === 'text' && !part.synthetic && !part.ignored)
        .map(part => part.text).join('');
      if (data.role === 'user') {
        // Compaction markers have no visible text. Do not block later turns.
        if (!text) {
          userId = undefined;
          continue;
        }
        userId = row.id;
        events.push({ ...base, kind: 'user', text, sourceMessageId: row.id });
        continue;
      }
      if (data.role !== 'assistant' || !userId || data.parentID !== userId || data.summary) continue;
      if (data.error) {
        const interrupted = data.error.name === 'MessageAbortedError';
        events.push({ ...base, kind: 'assistant_final', text: '', terminalStatus: interrupted ? 'ambiguous' : 'failed',
          terminalErrorCode: interrupted ? 'opencode_turn_interrupted' : 'opencode_turn_failed' });
      } else {
        if (!data.time?.completed || !['stop', 'length'].includes(data.finish) || !text
          || content.some(part => part.type === 'tool' && ['pending', 'running'].includes(part.state?.status))) continue;
        events.push({ ...base, kind: 'assistant_final', text, terminalStatus: 'completed' });
      }
      newOffset = row.seq;
      userId = undefined;
    }
    return { events, newOffset };
  }, source.dbPath) ?? { events: [], newOffset: offset };
}
