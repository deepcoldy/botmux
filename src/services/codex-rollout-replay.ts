import { realpathSync, statSync } from 'node:fs';
import { codexGenerationSessionIdFromRolloutPath, drainCodexRollout, type CodexBridgeEvent } from './codex-transcript.js';

/** A resumed rollout can copy the entire conversation to a new generation
 *  file. Scope event identities to the native session plus the originating
 *  raw record, so the bridge queue recognizes copied lines even when their
 *  byte offsets differ. Identity must NOT depend on parsed fallbacks such as
 *  the Date.now() timestamp used for missing/invalid timestamps — one
 *  persisted record would otherwise hash differently on every drain and be
 *  replayed as a fresh local turn. Events without a backing record keep
 *  their path/offset uuid (intra-file stability only). */
export function codexEventsWithStableIds(path: string, events: CodexBridgeEvent[]): CodexBridgeEvent[] {
  const sid = codexGenerationSessionIdFromRolloutPath(path)?.toLowerCase();
  if (!sid) return events;
  return events.map(event => {
    if (!event.rawId) return event;
    const prefix = `${path}:`;
    const offset = event.uuid.startsWith(prefix) ? Number(event.uuid.slice(prefix.length)) : undefined;
    return {
      ...event,
      ...(offset !== undefined && Number.isSafeInteger(offset) && offset >= 0
        ? { rolloutOffset: offset, rolloutPath: path }
        : {}),
      uuid: `codex:${sid}:${event.rawId}`,
    };
  });
}

/** Baseline attaches skip parsing history. Before rotating, register just the
 * consumed prefix as seen too; never absorb a terminal beyond the old cursor
 * or an incomplete line. Already ingested events have the same stable ids.
 * If the old file was removed, live events remain deduplicated by the queue. */
export function codexConsumedRolloutEvents(path: string, offset: number): CodexBridgeEvent[] {
  const prefix = `${path}:`;
  const consumed = drainCodexRollout(path, 0).events.filter(event =>
    event.uuid.startsWith(prefix) && Number(event.uuid.slice(prefix.length)) < offset,
  );
  return codexEventsWithStableIds(path, consumed);
}

/** True when two rollout paths name the same file through different
 *  spellings (a symlinked HOME such as /home/u -> /data00/home/u, or a
 *  CODEX_HOME reached via a link). The rotation follower must not treat such
 *  an alias as a new generation: re-attaching "fresh-empty" re-ingests the
 *  file from byte 0 under a new path prefix, so events without a raw record
 *  id get new identities and are replayed as live. */
export function isSameRolloutFile(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    if (realpathSync(a) === realpathSync(b)) return true;
  } catch { /* fall through to inode identity */ }
  try {
    const sa = statSync(a);
    const sb = statSync(b);
    return sa.dev === sb.dev && sa.ino === sb.ino;
  } catch {
    return false;
  }
}
