import { existsSync } from 'node:fs';
import { opencodeDbPath } from './opencode-paths.js';
import { openDatabaseSyncNow } from './sqlite-compat.js';
import { logger } from '../utils/logger.js';
import type { CodexBridgeEvent } from './codex-transcript.js';

interface MessageRow {
  id: string;
  type: string;
  seq: number;
  time_created: number;
  data: string;
}

interface PartRow {
  type: string;
  data: string;
}

export interface OpenCode2TranscriptSource {
  sessionId: string;
  dbPath: string;
}

/** 轮询约每秒一次；永久损坏/ schema 漂移会持续失败，warn 限频避免刷屏。 */
const DRAIN_WARN_INTERVAL_MS = 30_000;
let lastDrainWarnAtMs = 0;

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
    // 先解析整批消息记录，避免遇到损坏行或非对象载荷时提前确认或推进游标。
    const parsed = rows.map(row => {
      const data = JSON.parse(row.data);
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new Error('non-object session_message data');
      }
      return { row, data: data as Record<string, any> };
    });
    // 只有「空内容」的 assistant 行才需要 session_part 回填：2.5.1 观测到空数组，
    // 探针另见空字符串与 null。非空内联 content 是权威正文，绝不去碰分片表——这样
    // 无关的 session_part schema 漂移不会卡死一条完整内联回复。
    const needsHydration = (content: unknown): boolean => content == null
      || content === ''
      || (Array.isArray(content) && content.length === 0);
    const hydrateRows = parsed.filter(({ row, data }) =>
      row.type === 'assistant' && needsHydration(data.content));
    // 仅当确有行需要分片时才检查/准备 session_part：表不存在（旧版）则留空走内联；
    // 表存在但列 schema 漂移导致 prepare 失败时直接抛给外层保留游标，绝不确认空成功。
    if (hydrateRows.length > 0) {
      const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_part'").get();
      if (table) {
        const stmt = db.prepare("SELECT type,data FROM session_part WHERE message_id = ? AND session_id = ? AND type IN ('text', 'tool') ORDER BY ordinal");
        for (const { row, data } of hydrateRows) {
          const parts = stmt.all(row.id, source.sessionId) as PartRow[];
          data.content = parts.map(part => {
            const value = JSON.parse(part.data);
            if (value?.type !== part.type || (part.type === 'text' && typeof value.text !== 'string')) {
              throw new Error('invalid session_part data');
            }
            return value;
          });
        }
      }
    }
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
  } catch (err) {
    // 不推进游标，下一轮重试；但必须留痕，避免一条永久损坏的分片让该会话回复静默停摆。
    const now = Date.now();
    if (now - lastDrainWarnAtMs >= DRAIN_WARN_INTERVAL_MS) {
      lastDrainWarnAtMs = now;
      logger.warn('OpenCode 2 transcript drain failed; offset not advanced', source.sessionId, err instanceof Error ? err.message : String(err));
    }
    return empty;
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}
