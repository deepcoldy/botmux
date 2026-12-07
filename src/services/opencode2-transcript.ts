import { existsSync } from 'node:fs';
import { opencodeDbPath } from './opencode-paths.js';
import { openDatabaseSyncNow } from './sqlite-compat.js';
import type { CodexBridgeEvent } from './codex-transcript.js';

interface MessageRow {
  id: string;
  type: string;
  seq: number;
  time_created: number;
  data: string;
}

export interface OpenCode2TranscriptSource {
  sessionId: string;
  dbPath: string;
}

export function openCode2TranscriptSource(sessionId: string): OpenCode2TranscriptSource {
  return { sessionId, dbPath: opencodeDbPath() };
}

export function currentOpenCode2Offset(source: OpenCode2TranscriptSource): number {
  if (!existsSync(source.dbPath)) return -1;
  const db = openDatabaseSyncNow(source.dbPath, { readOnly: true });
  if (!db) return -1;
  try {
    const row = db.prepare('SELECT MAX(seq) AS seq FROM session_message WHERE session_id = ?')
      .get(source.sessionId) as { seq: number | null };
    return row?.seq ?? -1;
  } catch {
    return -1;
  } finally {
    db.close();
  }
}

function textContent(data: Record<string, any>): string {
  if (typeof data.content === 'string') return data.content;
  if (!Array.isArray(data.content)) return '';
  return data.content.filter(part => part?.type === 'text' && typeof part.text === 'string')
    .map(part => part.text).join('');
}

/** V2 回复行会原地更新。等待 idle 后再推进游标，重复读取的用户消息按原生 ID 去重。 */
export function drainOpenCode2Session(
  source: OpenCode2TranscriptSource,
  offset: number,
): { events: CodexBridgeEvent[]; newOffset: number } {
  const empty = { events: [] as CodexBridgeEvent[], newOffset: offset };
  if (!existsSync(source.dbPath)) return empty;
  const db = openDatabaseSyncNow(source.dbPath, { readOnly: true });
  if (!db) return empty;
  try {
    const rows = db.prepare(
      'SELECT id,type,seq,time_created,data FROM session_message WHERE session_id = ? AND seq > ? ORDER BY seq LIMIT 10000',
    ).all(source.sessionId, offset) as MessageRow[];
    // 先解析整批记录，避免遇到损坏行时提前确认或推进游标。
    const parsed = rows.map(row => ({ row, data: JSON.parse(row.data) as Record<string, any> }));
    const events: CodexBridgeEvent[] = [];
    let newOffset = offset;
    let finalText = '';
    let finalSeen = false;
    let runningTool = false;
    let userSeen = false;
    for (const { row, data } of parsed) {
      const base = {
        uuid: `${source.dbPath}#${source.sessionId}:${row.id}`,
        timestampMs: typeof data.time?.created === 'number' ? data.time.created : row.time_created,
        sourceSessionId: source.sessionId,
      };
      if (row.type === 'user' && typeof data.text === 'string') {
        events.push({ ...base, kind: 'user', text: data.text, sourceMessageId: row.id });
        userSeen = true;
        finalSeen = false;
        finalText = '';
        runningTool = false;
      } else if (row.type === 'assistant') {
        const parts = Array.isArray(data.content) ? data.content : [];
        runningTool = parts.some(part => part?.type === 'tool'
          && ['pending', 'running'].includes(part.state?.status));
        if (data.time?.completed != null && data.finish
          && !['tool-calls', 'tool_calls', 'error'].includes(data.finish) && !runningTool) {
          finalText = textContent(data);
          finalSeen = true;
        }
      } else if (row.type === 'idle') {
        const succeeded = data.outcome === 'succeeded';
        // 成功需要完整的终态；失败或中断时，遗留工具行可能仍标记为运行中。
        if (succeeded && (!finalSeen || runningTool)) break;
        if (userSeen) {
          const interrupted = ['interrupted', 'aborted', 'cancelled', 'canceled'].includes(data.outcome);
          events.push({
            ...base,
            kind: 'assistant_final',
            text: succeeded ? finalText : '',
            terminalStatus: succeeded ? 'completed' : interrupted ? 'ambiguous' : 'failed',
            ...(!succeeded ? { terminalErrorCode: interrupted ? 'opencode_turn_interrupted' : 'opencode_turn_failed' } : {}),
          });
        }
        newOffset = row.seq;
        userSeen = false;
        finalSeen = false;
        finalText = '';
        runningTool = false;
      }
    }
    return { events, newOffset };
  } catch {
    return empty;
  } finally {
    db.close();
  }
}
