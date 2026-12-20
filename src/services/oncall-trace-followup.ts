import { createHash } from 'node:crypto';
import type { TraceFollowupSettings } from '../core/oncall-trace-followup.js';
import { extractAuthoredMessageText } from '../im/lark/message-parser.js';
import { scrubSecrets } from './insight/scrub.js';
import { boundedTraceText } from './oncall-trace-artifact.js';
import { scrubTraceArtifactText } from './oncall-trace-scrub.js';

export interface FollowupCursor {
  phase: 'initial' | 'final' | 'done' | 'failed';
  sessionClosedAt?: string;
  until: number;
  nextAt: number;
  failures: number;
  messageKeys: string[];
}

export interface FollowupRead {
  threadId?: string;
  messages: any[];
}

export type ReadThread = (appId: string, chatId: string, rootId: string, limit: number) => Promise<FollowupRead>;

export function advanceFollowup(cursor: FollowupCursor, final: boolean, failed: boolean, now: number): FollowupCursor {
  // A late initial retry that reaches the deadline is the first final
  // attempt. It must not spend the final retry budget on earlier failures.
  const failures = failed ? (final && cursor.phase === 'initial' ? 1 : cursor.failures + 1) : 0;
  const phase = final ? 'final' : cursor.phase;
  if (failed && failures < 3) {
    const retry = now + failures * 5 * 60_000;
    return { ...cursor, phase, failures, nextAt: final ? retry : Math.min(cursor.until, retry) };
  }
  if (!final) return { ...cursor, phase: 'final', failures: 0, nextAt: cursor.until };
  return { ...cursor, phase: failed ? 'failed' : 'done', failures, nextAt: 0 };
}

/** The client returns a bounded chronological tail. Prefer the latest
 * conclusions when either budget runs out, then restore chronological order. */
export function projectFollowup(
  read: FollowupRead, settings: TraceFollowupSettings, keys: string[],
  context: { chatId: string; rootId: string; chat: boolean; unverified?: boolean; since: number; through: number; turns: Set<string> },
) {
  const seen = new Set(keys);
  const messages: Array<{ messageId: string; at: string; text: string; truncated?: true }> = [];
  let truncated = !!context.unverified || read.messages.length > settings.maxMessages;
  let remaining = settings.maxBytes - Buffer.byteLength('{"schemaVersion":1,"messages":[],"truncated":false}\n');
  const candidates = context.unverified ? [] : read.messages.slice(-settings.maxMessages).reverse();
  for (const item of candidates) {
    const id = item?.message_id;
    const time = Number(item?.create_time);
    if (typeof id !== 'string' || !/^[\w-]{1,128}$/.test(id) || id === context.rootId || context.turns.has(id)
      || item.chat_id !== context.chatId
      || (context.chat ? item.thread_id || item.root_id
        : !read.threadId || item.thread_id !== read.threadId || item.root_id && item.root_id !== context.rootId)
      || item.deleted || item.sender?.sender_type !== 'user' || !['text', 'post'].includes(item.msg_type)
      || !Number.isSafeInteger(time) || time <= context.since || time > context.through) continue;
    const key = createHash('sha256').update(id).digest('hex');
    if (seen.has(key)) continue;
    const raw = item.body?.content;
    if (typeof raw !== 'string' || Buffer.byteLength(raw) > 256 * 1024) { truncated = true; continue; }
    let text: string;
    try {
      if (item.msg_type === 'text' && typeof JSON.parse(raw)?.text !== 'string') continue;
      text = extractAuthoredMessageText(item.msg_type, raw).trim();
    } catch { truncated = true; continue; }
    if (!text) continue;
    const header = { messageId: id, at: new Date(time).toISOString() };
    const budget = remaining - Buffer.byteLength(JSON.stringify({ ...header, text: '', truncated: true })) - 1;
    if (budget < 4) { truncated = true; break; }
    const clean = scrubSecrets(scrubTraceArtifactText(text));
    let part = boundedTraceText(clean, Math.min(8192, budget));
    // JSON escaping counts against the on-disk budget too.
    while (Buffer.byteLength(JSON.stringify(part.text)) - 2 > budget) {
      part = boundedTraceText(clean, Math.floor(Buffer.byteLength(part.text) / 2));
    }
    if (!part.text) { truncated = true; break; }
    truncated ||= part.truncated;
    const row = { ...header, text: part.text, ...(part.truncated ? { truncated: true as const } : {}) };
    remaining -= Buffer.byteLength(JSON.stringify(row)) + 1;
    messages.push(row);
    seen.add(key);
  }
  messages.reverse();
  return {
    messageKeys: [...seen], count: messages.length, truncated,
    from: messages[0]?.at, through: messages.at(-1)?.at,
    artifact: JSON.stringify({ schemaVersion: 1, messages, truncated }) + '\n',
  };
}
