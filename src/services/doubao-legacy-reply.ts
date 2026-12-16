import { createHash } from 'node:crypto';
import { statSync, type Stats } from 'node:fs';
import { dirname, join } from 'node:path';
import { scanJsonlFromOffset } from './jsonl-cursor.js';
import { DOUBAO_EXPORT_MAX_ROW_BYTES } from './doubao-export-json.js';
import { doubaoExportFrontier, type DoubaoExportFrontier } from './doubao-transcript.js';
import type { CodexPendingTurn } from './codex-bridge-queue.js';

const digest = (text: string) => createHash('sha256').update(text).digest('hex');

/** Legacy files have no answer IDs. Check the whole history or decline it.
 *  Only complete, already drained files are eligible. Cap each synchronous
 *  scan at the existing single-export-row budget, even across many turns. */
export function legacyReplySnapshot(path: string, consumed: number) {
  try {
    const assignment = statSync(join(dirname(path), 'assignment.md'));
    const trajectory = statSync(path);
    if (trajectory.size === consumed && [assignment, trajectory].every(file =>
      file.isFile() && file.size > 0 && file.size <= DOUBAO_EXPORT_MAX_ROW_BYTES)) {
      return { assignment, trajectory };
    }
  } catch { /* Optional evidence must never prevent the normal export. */ }
}

function unchanged(before: Stats, after: Stats): boolean {
  return before.dev === after.dev && before.ino === after.ino && before.size === after.size
    && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs;
}

/** A late, ID-less final can follow the NEXT user row. Matching just the
 *  tail would send it to the wrong turn. Require exactly one closed interval
 *  per assignment, with no missing or extra rows. 2.31.4 may omit only the
 *  first user row. The current request always needs an explicit exact match. */
export function legacyDoubaoReply(path: string, turn: CodexPendingTurn, frontier: DoubaoExportFrontier,
  before: NonNullable<ReturnType<typeof legacyReplySnapshot>>): string | undefined {
  if (turn.isLocal || turn.passedBySuccessor || !turn.nativeUserProof || turn.recoveryJsonlPathAtMark !== path
    || frontier.index !== frontier.queryCount - 1 || frontier.index < 1) return;
  const stable = () => {
    const current = legacyReplySnapshot(path, before.trajectory.size);
    return current && unchanged(before.trajectory, current.trajectory) && unchanged(before.assignment, current.assignment);
  };
  if (!stable()) return;
  const queries: string[] = [];
  const checked = doubaoExportFrontier(path, turn, text => queries.push(digest(text)));
  // An old retry can echo the same input even AFTER the next submit. An
  // identical prior assignment makes the candidate impossible to disambiguate.
  if (checked?.assignmentHash !== frontier.assignmentHash || checked.index !== frontier.index
    || queries.indexOf(turn.nativeUserProof.hash) !== frontier.index) return;

  let index = 0;
  let open = false;
  let answer: string | undefined;
  const pending = new Set<string>();
  const priorAnswers = new Set<string>();
  const reject = (): never => { throw new Error('ambiguous Doubao trajectory'); };
  const scan = scanJsonlFromOffset(path, 0, {
    expectedStat: before.trajectory, endOffset: before.trajectory.size,
    strictUtf8: true,
    onLine(line, start) {
      if (index >= queries.length) reject();
      const row = JSON.parse(line);
      // JSON escapes can introduce lone surrogates even in valid UTF-8.
      // Hashing or forwarding them as UTF-8 would silently substitute U+FFFD.
      if (typeof row.content === 'string' && /[\uD800-\uDFFF]/u.test(row.content)) reject();
      if (row.role === 'user') {
        // Require all prior turns to have closed before this exact submit,
        // and never recover a pair already present when the mark was armed.
        if (index === frontier.index && start !== turn.recoveryOffsetAtMark) reject();
        if (open || typeof row.content !== 'string' || digest(row.content) !== queries[index]) reject();
        open = true;
        return;
      }
      if (start === 0 && row.role === 'assistant') open = true;
      if (!open) reject();
      if (row.role === 'tool') {
        if (typeof row.content !== 'string' || !pending.delete(row.tool_call_id)) reject();
        return;
      }
      if (row.role !== 'assistant') reject();
      if (row.tool_calls !== undefined) {
        if (!Array.isArray(row.tool_calls) || !row.tool_calls.length) reject();
        for (const call of row.tool_calls) {
          if (typeof call?.id !== 'string' || !call.id || pending.has(call.id)
            || typeof call.function?.name !== 'string' || !call.function.name) reject();
          pending.add(call.id);
        }
        return;
      }
      if (pending.size || typeof row.content !== 'string' || !row.content.trim()) reject();
      const hash = digest(row.content.trim());
      if (index === frontier.index) {
        if (priorAnswers.has(hash)) reject();
        answer = row.content;
      } else priorAnswers.add(hash);
      open = false;
      index++;
    },
  });
  if (scan?.newOffset === before.trajectory.size && index === queries.length && stable()) return answer;
}
