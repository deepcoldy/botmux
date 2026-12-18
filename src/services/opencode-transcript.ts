import { withDb } from '../adapters/cli/opencode.js';
import { logger } from '../utils/logger.js';
import type { CodexBridgeEvent } from './codex-transcript.js';
import type { OpenCode2TranscriptSource } from './opencode2-transcript.js';

export function currentOpenCodeOffset(source: OpenCode2TranscriptSource): number {
  return withDb(db => db.prepare('SELECT MAX(rowid) AS seq FROM message WHERE session_id = ?')
    .get(source.sessionId)?.seq, source.dbPath) ?? -1;
}

/** 轮询约每秒一次；永久损坏/schema 漂移会持续失败，warn 限频避免刷屏。 */
const DRAIN_WARN_INTERVAL_MS = 30_000;
let lastDrainWarnAtMs = 0;
function warnDrain(stage: string, source: OpenCode2TranscriptSource, detail: unknown): void {
  const now = Date.now();
  if (now - lastDrainWarnAtMs < DRAIN_WARN_INTERVAL_MS) return;
  lastDrainWarnAtMs = now;
  logger.warn(
    `OpenCode 1 transcript drain skipped unreadable ${stage}; session=${source.sessionId}`,
    detail instanceof Error ? detail.message : String(detail),
  );
}

function parseJsonObject(raw: unknown): Record<string, any> | undefined {
  if (typeof raw !== 'string') return undefined;
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : undefined;
  } catch {
    return undefined;
  }
}

// V1 updates assistant messages in place and never writes a V2 idle row.
// Keep the user row visible until its own final answer has been committed.
// One unreadable row/part must not discard the valid events already built in
// this batch (or silently stall the bridge): isolate it and keep draining the
// rest. The cursor only advances on a committed terminal row, so an in-place
// completion update to an earlier row is never skipped.
export function drainOpenCodeSession(source: OpenCode2TranscriptSource, offset: number) {
  const fallback = { events: [] as CodexBridgeEvent[], newOffset: offset };
  return withDb(db => {
    try {
      const messages = db.prepare(
        'SELECT rowid AS seq, id, time_created, data FROM message WHERE session_id = ? AND rowid > ? ORDER BY rowid LIMIT 10000',
      ).all(source.sessionId, offset) as Array<{ seq: number; id: string; time_created: number; data: string }>;
      const parts = db.prepare('SELECT data FROM part WHERE session_id = ? AND message_id = ? ORDER BY id');
      const events: CodexBridgeEvent[] = [];
      let newOffset = offset;
      let userId: string | undefined;
      for (const row of messages) {
        const data = parseJsonObject(row.data);
        if (!data) {
          warnDrain(`message row ${row.id}`, source, row.data);
          continue;
        }
        const base = {
          uuid: `${source.dbPath}#${source.sessionId}:${row.id}`,
          timestampMs: row.time_created,
          sourceSessionId: source.sessionId,
        };
        let content: Array<Record<string, any>> = [];
        // An unreadable part may carry unseen answer text; dropping it and
        // confirming "completed" would publish a truncated reply. Treat the
        // message as not safely terminal instead (retry / watchdog).
        let hadUnreadablePart = false;
        try {
          const partRows = parts.all(source.sessionId, row.id) as Array<{ data: string }>;
          content = partRows.flatMap(part => {
            const parsed = parseJsonObject(part.data);
            if (!parsed) {
              hadUnreadablePart = true;
              warnDrain(`part of message ${row.id}`, source, part.data);
              return [];
            }
            return [parsed];
          });
        } catch (error) {
          hadUnreadablePart = true;
          warnDrain(`parts of message ${row.id}`, source, error);
          content = [];
        }
        const text = content.filter(part => part.type === 'text' && !part.synthetic && !part.ignored)
          .map(part => typeof part.text === 'string' ? part.text : '').join('');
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
          if (hadUnreadablePart) continue;
          if (!data.time?.completed || !['stop', 'length'].includes(data.finish) || !text
            || content.some(part => part.type === 'tool' && ['pending', 'running'].includes(part.state?.status))) continue;
          events.push({ ...base, kind: 'assistant_final', text, terminalStatus: 'completed' });
        }
        newOffset = row.seq;
        userId = undefined;
      }
      return { events, newOffset };
    } catch (error) {
      // Schema drift / SQL failure: do not advance the cursor; retry next tick.
      warnDrain('drain', source, error);
      return fallback;
    }
  }, source.dbPath) ?? fallback;
}
