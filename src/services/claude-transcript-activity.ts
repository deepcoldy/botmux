import { statSync } from 'node:fs';

export interface ClaudeTranscriptActivity {
  mtimeMs: number;
  size: number;
}

/** Total activity order shared by resume mirroring, pid-state path resolution
 * and transcript recovery. A later write wins; size breaks coarse-filesystem
 * mtime ties. Callers own the final exact-tie policy (expected cwd, adopted cwd,
 * current path, or an ambiguity refusal), so this comparator never makes it. */
export function compareClaudeTranscriptActivity(
  a: ClaudeTranscriptActivity,
  b: ClaudeTranscriptActivity,
): number {
  return a.mtimeMs - b.mtimeMs || a.size - b.size;
}

/** Lexical paths can differ when Claude's config/home is symlinked and the
 *  kernel returns a realpath'd fd target. Rotation is a file-generation change,
 *  not a spelling change: never rotate between aliases of one inode. */
export function sameClaudeTranscriptFile(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    const left = statSync(a);
    const right = statSync(b);
    return left.dev === right.dev && left.ino === right.ino;
  } catch {
    return false;
  }
}
