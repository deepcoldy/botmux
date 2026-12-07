import { existsSync } from 'node:fs';
import { isOpenCodeSessionId, latestOpenCodeSessionForBotmuxSession } from '../adapters/cli/opencode.js';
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

/** 复用适配器的 `<session_id>` 文本反查规则，在预检、buildArgs 与 bridge 挂接前锁定原生会话 ID。 */
export function resolveOpenCode2ResumeSessionId(
  botmuxSessionId?: string,
  persistedNativeId?: string,
  dbPath?: string,
): string | undefined {
  if (isOpenCodeSessionId(persistedNativeId)) return persistedNativeId;
  return botmuxSessionId ? latestOpenCodeSessionForBotmuxSession(botmuxSessionId, 'v2', dbPath) : undefined;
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
    try { db.close(); } catch { /* ignore */ }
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
    // 先解析整批记录，避免遇到损坏行或非对象载荷时提前确认或推进游标。
    const parsed = rows.map(row => {
      const data = JSON.parse(row.data);
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new Error('non-object session_message data');
      }
      return { row, data: data as Record<string, any> };
    });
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
        const rowRunningTool = parts.some(part => part?.type === 'tool'
          && ['pending', 'running'].includes(part.state?.status));
        if (rowRunningTool) runningTool = true;
        if (data.time?.completed != null && data.finish
          && !['tool-calls', 'tool_calls', 'error'].includes(data.finish) && !rowRunningTool) {
          finalText = textContent(data);
          finalSeen = true;
        } else {
          // 后续 assistant 行若非终态（工具调用、错误或流式写入中），清除之前暂存的终态文本。
          finalSeen = false;
          finalText = '';
        }
      } else if (row.type === 'idle') {
        if (!userSeen) {
          // 基线之前已开始回合的收尾 idle：直接推进游标跳过，避免在途重启后游标永久卡死。
          newOffset = row.seq;
          finalSeen = false;
          finalText = '';
          runningTool = false;
          continue;
        }
        const succeeded = data.outcome === 'succeeded';
        // 成功需要完整的终态；失败或中断时，遗留工具行可能仍标记为运行中。
        if (succeeded && (!finalSeen || runningTool)) break;
        const interrupted = ['interrupted', 'aborted', 'cancelled', 'canceled'].includes(data.outcome);
        events.push({
          ...base,
          kind: 'assistant_final',
          text: succeeded ? finalText : '',
          terminalStatus: succeeded ? 'completed' : interrupted ? 'ambiguous' : 'failed',
          ...(!succeeded ? { terminalErrorCode: interrupted ? 'opencode_turn_interrupted' : 'opencode_turn_failed' } : {}),
        });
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
    try { db.close(); } catch { /* ignore */ }
  }
}
