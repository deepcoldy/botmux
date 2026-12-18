import { fstatSync, readSync } from 'node:fs';

export const maxEventBytes = 64 * 1024;

/** Walk complete JSONL records from the tail, with bounded memory. Used
 * under the trace lock for retention and overflow feedback receipt checks. */
export function* reverseTraceEvents(fd: number) {
  let end = fstatSync(fd).size;
  let suffix = Buffer.alloc(0);
  let tail = true;
  while (end > 0) {
    const size = Math.min(end, maxEventBytes);
    end -= size;
    const chunk = Buffer.alloc(size);
    if (readSync(fd, chunk, 0, size, end) !== size) throw new Error('trace_read_failed');
    const bytes = Buffer.concat([chunk, suffix]);
    let stop = bytes.length;
    if (tail) {
      if (bytes[--stop] !== 10) throw new Error('trace_partial_event');
      tail = false;
    }
    while (stop > 0) {
      const start = bytes.lastIndexOf(10, stop - 1) + 1;
      if (stop - start >= maxEventBytes) throw new Error('trace_event_too_large');
      if (!start && end) break;
      yield JSON.parse(bytes.toString('utf8', start, stop));
      stop = start - 1;
    }
    suffix = bytes.subarray(0, Math.max(0, stop));
  }
}
