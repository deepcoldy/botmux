import { createHash } from 'node:crypto';
import { buildSafeInsightConversation } from '../services/insight/report.js';
import { readSessionTurns } from '../services/session-turns.js';
import { TurnSendLedger } from '../services/turn-send-ledger.js';
import { scheduleResultTargetKeyPrefix } from '../core/schedule-result-ledger-key.js';
import { isSchedulePrivateSessionChatId } from '../core/types.js';
import type { ResolvedTranscriptPath } from '../services/transcript-resolver.js';
import type { StructuredHistoryMessage, SessionHistorySessionRecord } from './session-history-structured.js';

/** Local transcripts have the same authority boundary as /turns and /insight. */
export function localSessionHistoryAllowed(chatId: string | undefined, legacyAuthed: boolean): boolean {
  return !isSchedulePrivateSessionChatId(chatId) || legacyAuthed;
}

/** Defense-in-depth for a stale/missing aggregate row: if the owning daemon
 * resolved the session as a private local-history source, a non-host caller must
 * not receive it even when the aggregator had no chatId for the pre-check.
 * Unparseable/non-local upstream bodies are passed through unchanged. */
export function localHistoryResponsePermitted(bodyText: string, legacyAuthed: boolean): boolean {
  if (legacyAuthed) return true;
  try {
    return (JSON.parse(bodyText) as { source?: unknown })?.source !== 'local';
  } catch {
    return true;
  }
}

export class InvalidLocalHistoryCursorError extends Error {}

export interface LocalHistoryReadOptions {
  /** Pin the native transcript resolution. Production omits this so the real
   * resolver runs; tests use it to point at a temp fixture without module mocks. */
  transcriptResolution?: ResolvedTranscriptPath | null;
}

/** Read only the execution session's safe projection. Recipient chats and
 * Feishu caches are never consulted, including when the transcript is absent. */
export function readLocalSessionHistory(
  session: SessionHistorySessionRecord, params: URLSearchParams, dataDir: string,
  options: LocalHistoryReadOptions = {},
): Record<string, unknown> {
  const limit = Math.min(Math.max(Number.parseInt(params.get('limit') ?? '80', 10) || 80, 1), 200);
  const binding = createHash('sha256').update(JSON.stringify([
    session.sessionId, session.larkAppId, session.cliId, session.cliSessionId,
  ])).digest('hex');
  const cursor = params.get('pageToken');
  let before: number | undefined;
  let prefixDigest: string | undefined;
  if (cursor) {
    try {
      const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
      if (value.kind !== 'local-session-history' || value.binding !== binding
        || !Number.isSafeInteger(value.before) || value.before < 0
        || !/^[a-f0-9]{64}$/.test(value.prefixDigest)) throw new Error();
      before = value.before;
      prefixDigest = value.prefixDigest;
    } catch { throw new InvalidLocalHistoryCursorError('invalid_page_token'); }
  }
  const conversation = buildSafeInsightConversation({
    sessionId: session.sessionId, cliId: session.cliId ?? 'unknown',
    cliSessionId: session.cliSessionId, cwd: session.workingDir, larkAppId: session.larkAppId,
  }, {
    returnAll: true, maxTranscriptBytes: 8 * 1024 * 1024,
    ...(options.transcriptResolution !== undefined
      ? { transcriptResolution: options.transcriptResolution }
      : {}),
  });
  const messages: StructuredHistoryMessage[] = [];
  const append = (id: string, text: string | undefined, senderType: string, at?: number) => {
    if (!text?.trim()) return;
    messages.push({ messageId: `local:${id}`, senderId: senderType === 'user' ? session.ownerOpenId ?? 'local-user' : 'local-execution',
      senderType, senderName: senderType === 'user' ? '任务输入' : senderType === 'system' ? '执行状态' : 'CLI',
      msgType: 'text', content: text, parts: [{ type: 'markdown', text }], reactions: [],
      ...(at !== undefined ? { createTime: at } : {}) });
  };
  if (conversation.status === 'ok') {
    for (const message of conversation.messages) {
      const event = message.event;
      const text = message.text ?? (event ? [
        event.evidence?.command?.text ?? event.intent?.subject,
        event.evidence?.output?.text,
        `执行状态：${event.status}${event.result?.category ? ` (${event.result.category})` : ''}`,
      ].filter(Boolean).join('\n\n') : undefined);
      append(message.id, text, message.role === 'agent' ? 'app' : message.role === 'user' ? 'user' : 'system', message.turnAtMs);
    }
  }
  if (!messages.length) {
    // The audit store has its own bounded retention. Consume its pages before
    // selecting the newest display window, rather than freezing at page one.
    const turns = [];
    let since = 0;
    for (let page = 0; page < 20; page++) {
      const result = readSessionTurns(dataDir, session.sessionId, since, 100);
      turns.push(...result.turns);
      const next = Number(result.next);
      if (result.turns.length < 100 || !Number.isSafeInteger(next) || next <= since) break;
      since = next;
    }
    for (const turn of turns) {
      turn.inbound.forEach((input, index) => append(`${turn.turnId}:input:${index}`, input.text, 'user', turn.at));
      turn.replies.forEach((reply, index) => append(`${turn.turnId}:reply:${index}`, reply.text, 'app', reply.at));
    }
  }
  const runs = Object.values(session.scheduledRuns ?? (session.scheduledRun ? { current: session.scheduledRun } : {})).slice(-100);
  if (runs.length && session.larkAppId) {
    const ledger = new TurnSendLedger(dataDir);
    try {
      const receipts = ledger.inspect({ sessionId: session.sessionId, larkAppId: session.larkAppId });
      for (const run of runs) {
        const route = run.resultDelivery;
        const targets = route ? [...route.users.map(id => ({ kind: 'user' as const, id })), ...route.chats.map(id => ({ kind: 'chat' as const, id }))] : [];
        const delivered = targets.length > 0 && targets.every(target => {
          const matches = receipts.filter(receipt => receipt.turnId.startsWith(`${scheduleResultTargetKeyPrefix(run.turnId, target)}:`));
          return matches.length > 0 && matches.every(receipt => receipt.state === 'completed');
        });
        append(`${run.turnId}:delivery`, `结果投递：${delivered ? '已确认' : '未确认'}${run.silent ? '（静默任务）' : ''}`, 'system');
      }
    } catch {
      append('delivery-unavailable', '结果投递记录暂不可读取', 'system');
    } finally { ledger.close(); }
  }
  const end = before ?? messages.length;
  if (end > messages.length) throw new InvalidLocalHistoryCursorError('invalid_page_token');
  const digest = (count: number) => createHash('sha256').update(JSON.stringify(messages.slice(0, count))).digest('hex');
  if (before !== undefined && prefixDigest !== digest(before)) throw new InvalidLocalHistoryCursorError('invalid_page_token');
  const start = Math.max(0, end - limit);
  return { ok: true, source: 'local', scope: session.scope ?? 'chat', ownerOpenId: session.ownerOpenId,
    messages: messages.slice(start, end), hasMore: start > 0,
    ...(start > 0 ? { pageToken: Buffer.from(JSON.stringify({ kind: 'local-session-history', binding, before: start, prefixDigest: digest(start) })).toString('base64url') } : {}),
    ...(!messages.length ? { hint: 'local_history_unavailable' } : {}) };
}
