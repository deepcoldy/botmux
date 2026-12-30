import { statSync } from 'node:fs';
import { scanJsonlFromOffset } from './jsonl-cursor.js';
import type { TranscriptEvent } from './claude-transcript.js';

/** Only bytes appended to this same transcript after PreCompact can prove
 * idle maintenance. A restored or rotated file must not lend its markers. */
export function beginIdleCompaction(path: string, startedAtMs: number) {
  try {
    const { dev, ino, size } = statSync(path);
    return { path, startedAtMs, dev, ino, size };
  } catch { return undefined; }
}

type IdleCompaction = NonNullable<ReturnType<typeof beginIdleCompaction>>;

/** Claude also writes a compact_boundary when compacting in a real turn.
 * Require the native idle marker as well, and reject any other work, even
 * if it was already drained by the bridge and did not open a managed turn. */
export function onlyIdleCompactionSince(start: IdleCompaction): boolean {
  try {
    const stat = statSync(start.path);
    if (stat.dev !== start.dev || stat.ino !== start.ino || stat.size <= start.size
      || stat.size - start.size > 4 * 1024 * 1024) return false;

    let boundary = false;
    let idle = false;
    let other = false;
    const cursor = scanJsonlFromOffset(start.path, start.size, {
      expectedStat: stat, endOffset: stat.size, strictUtf8: true,
      onLine: line => {
        if (other) return;
        const ev = JSON.parse(line) as TranscriptEvent & { tag?: string };
        if (ev.isSidechain || (ev.timestamp && !(Date.parse(ev.timestamp) >= start.startedAtMs))) {
          other = true;
        } else if (!boundary && ev.type === 'system' && ev.subtype === 'compact_boundary'
          && ev.compactMetadata?.trigger === 'auto') {
          boundary = true;
        } else if (boundary && !idle && ev.type === 'system' && ev.subtype === 'informational'
          && ev.tag === 'compacted_while_away') {
          idle = true;
        } else if (!(boundary && ev.type === 'user' && ev.isCompactSummary === true)) {
          other = true;
        }
      },
    });
    return cursor?.newOffset === stat.size && idle && !other;
  } catch { return false; }
}
