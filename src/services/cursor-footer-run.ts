/**
 * Cursor's JSONL mirror ends each turn with a mutable run of role-less status
 * records. The next turn truncates that run and writes from its first byte, so
 * every byte-offset reader must park at the start of the whole trailing run.
 * Blank lines deliberately do not break the run; malformed or conversation
 * records do. Shared by the bridge drainer and the TODO progress reader.
 */
export function isCursorStatusFooterObject(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as { role?: unknown; message?: { role?: unknown } };
  return (record.role ?? record.message?.role) === undefined;
}

export class CursorFooterRunTracker {
  private runStart: number | undefined;

  get start(): number | undefined {
    return this.runStart;
  }

  /** Feed a raw-JSON parse result. Any non-footer value, including a parse
   *  failure sentinel, ends the trailing run. */
  observeParsed(lineStart: number, value: unknown): void {
    if (isCursorStatusFooterObject(value)) this.runStart ??= lineStart;
    else this.runStart = undefined;
  }

  /** JSONL adapter for shared scanJsonlFromOffset. Empty lines leave the run
   *  intact, matching scanCursorWindow's raw-byte loop. */
  observeLine(line: string, lineStart: number): void {
    if (line.length === 0) return;
    try {
      this.observeParsed(lineStart, JSON.parse(line));
    } catch {
      this.runStart = undefined;
    }
  }
}
