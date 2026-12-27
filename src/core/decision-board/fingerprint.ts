/** Server-side content fingerprints shared by Card actions and their SQLite write transactions. */
import { createHash } from 'node:crypto';
import type { BoardDraft, BoardState } from './model.js';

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

export interface BoardSubtreeFingerprintNode {
  seq: number;
  rev: number;
  state: BoardState;
}

/** Exact confirmed subtree, including revisions/states so reopening or reparenting invalidates the action. */
export function boardSubtreeFingerprint(nodes: readonly BoardSubtreeFingerprintNode[]): string {
  const normalized = nodes.map(node => [node.seq, node.rev, node.state] as const).sort((a, b) => a[0] - b[0]);
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}
