import { closeSync } from 'node:fs';
import { readBoundedFileSync } from '../../utils/bounded-file.js';
import { openSafeRegularFileFd } from '../safe-transcript-open.js';

export interface JsonlReadResult {
  entries: any[];
  asOf?: string;
  partial: boolean;
}

export interface ReadJsonlOptions {
  maxBytes?: number;
  writableTreeRoot?: string;
}

/** Guard the single-threaded daemon: insight parse is synchronous (full
 *  readFileSync + per-line JSON.parse), so an oversized transcript would block
 *  the event loop and spike RSS — and the overview path parses up to 500 of them
 *  per request. Insight is advisory, so a transcript past this ceiling is skipped
 *  (partial:true, no spans) rather than read whole. Normal sessions are far below
 *  this; only pathological multi-month transcripts trip it. */
const MAX_TRANSCRIPT_BYTES = 32 * 1024 * 1024;

/** Full-file JSONL reader for pull-mode insight.
 *  It commits only complete newline-terminated rows and discards the trailing
 *  partial row, matching the live transcript bridge's half-write tolerance.
 *  Opens non-blocking and no-follow (`O_RDONLY | O_NOFOLLOW | O_NONBLOCK`),
 *  verifies `fstatSync(fd).isFile()`, and enforces `writableTreeRoot` ancestor
 *  containment when provided so symlinks and FIFOs fail closed without hanging. */
export function readCompleteJsonlObjects(
  path: string,
  maxBytesOrOpts: number | ReadJsonlOptions = MAX_TRANSCRIPT_BYTES,
  writableTreeRootArg?: string,
): JsonlReadResult {
  const maxBytes = typeof maxBytesOrOpts === 'number'
    ? maxBytesOrOpts
    : (maxBytesOrOpts?.maxBytes ?? MAX_TRANSCRIPT_BYTES);
  const writableTreeRoot = typeof maxBytesOrOpts === 'number'
    ? writableTreeRootArg
    : maxBytesOrOpts?.writableTreeRoot;
  const ceiling = Math.min(MAX_TRANSCRIPT_BYTES, Math.max(0, maxBytes));
  const { fd, stat } = openSafeRegularFileFd(path, writableTreeRoot);
  let asOf: string;
  let content: Buffer | undefined;
  try {
    asOf = new Date(stat.mtimeMs).toISOString();
    content = readBoundedFileSync(fd, ceiling);
  } finally { closeSync(fd); }
  if (!content) return { entries: [], asOf, partial: true };
  const raw = content.toString('utf8');
  const lastNl = raw.lastIndexOf('\n');
  const partial = raw.length > 0 && lastNl !== raw.length - 1;
  const committed = lastNl >= 0 ? raw.slice(0, lastNl) : '';
  const entries: any[] = [];
  for (const line of committed.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object') entries.push(parsed);
    } catch {
      // Skip malformed committed rows defensively; insight is advisory.
    }
  }
  return { entries, asOf, partial };
}
