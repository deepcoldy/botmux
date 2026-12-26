/** Server-side content fingerprints shared by Card actions and their SQLite write transactions. */
import { createHash } from 'node:crypto';
import type { BoardDraft } from './model.js';

/** Same-millisecond edits must not inherit the confirmation given to different content. */
export function boardDraftContentFingerprint(draft: BoardDraft): string {
  return createHash('sha256').update(JSON.stringify({
    seq: draft.seq,
    choice: draft.choice?.trim() || '',
    text: draft.text.replace(/\r\n/g, '\n'),
    fileIds: [...draft.fileIds],
    baseRev: draft.baseRev,
  })).digest('hex');
}

/** The exact subtree confirmed for a cascading close, including ended nodes and reparenting. */
export function boardSubtreeFingerprint(seqs: readonly number[]): string {
  return createHash('sha256').update(JSON.stringify([...new Set(seqs)].sort((a, b) => a - b))).digest('hex');
}
