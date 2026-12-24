import { statSync } from 'node:fs';
import { scanJsonlBackward } from './jsonl-cursor.js';

const SESSION_ID_TAG = /<session_id>([^<]+)<\/session_id>/;

/**
 * A session's fixed declarations (routing, skills, identity, …) when they reach
 * Codex through a hook instead of the composer. The envelope puts them first and
 * closes them with the `<session_id>` tag, so the same text can be cut back out
 * of an envelope, or out of the `developer` record Codex keeps of it in the
 * rollout. That record serves two readers: the compaction hook repeats it (Codex
 * drops hook context when it compacts), and submit verification uses it as proof
 * that a rollout belongs to a session.
 */
export function sessionRulesIn(text: string, sessionId?: string): string | undefined {
  if (!/^<(?:botmux_|identity>|session_id>)/.test(text)) return undefined;
  const tag = SESSION_ID_TAG.exec(text);
  return tag && (sessionId === undefined || tag[1] === sessionId)
    ? text.slice(0, tag.index + tag[0].length) : undefined;
}

/** The session whose opening went to this rollout, if its hook has said so. Asked
 *  repeatedly right after an opening, so only the end of the file is read. */
export function sessionDeclaredInRollout(rolloutPath: string): string | undefined {
  return SESSION_ID_TAG.exec(newestSessionRules(rolloutPath, 2 * 1024 * 1024) ?? '')?.[1];
}

/** The newest declarations in a Codex rollout. A native fork inherits its
 *  source's copy and is given no other, so any session's will do. */
export function readCodexSessionRules(rolloutPath: string): string | undefined {
  return newestSessionRules(rolloutPath, Number.POSITIVE_INFINITY);
}

function newestSessionRules(rolloutPath: string, maxBytes: number): string | undefined {
  let rules: string | undefined;
  try {
    const size = statSync(rolloutPath).size;
    scanJsonlBackward(rolloutPath, {
      endOffset: size,
      floor: Math.max(0, size - maxBytes),
      dropPartialAtFloor: true,
      onLine: line => {
        if (!line.includes('<session_id>')) return false;
        let record: any;
        try { record = JSON.parse(line.toString('utf8')); } catch { return false; }
        const payload = record?.type === 'response_item' ? record.payload : undefined;
        if (payload?.type !== 'message' || payload.role !== 'developer' || !Array.isArray(payload.content)) return false;
        for (const part of payload.content) {
          if (typeof part?.text === 'string') rules ??= sessionRulesIn(part.text);
        }
        return rules !== undefined;
      },
    });
  } catch { /* missing or unreadable rollout */ }
  return rules;
}
