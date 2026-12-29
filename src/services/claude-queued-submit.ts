/**
 * Weak evidence that a just-written input may still sit in Claude Code's own
 * type-ahead queue.
 *
 * Claude Code often records a message typed during a running turn as a bare
 * `queue-operation enqueue` without `content`. The text reaches the transcript
 * only when the queue lets go: in the `user` record after the running turn ends
 * (minutes later), or in the `remove` record (usually with a `queued_command`
 * attachment) when that turn absorbs it. Until then no content match is
 * possible, yet the message is not lost.
 *
 * A bare enqueue can equally belong to a peer message, so `queued` proves
 * nothing about THIS input. It only justifies postponing the "not confirmed"
 * verdict; callers must bound that wait.
 */
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

/** Enter is retried for a few seconds and a parked draft is submitted once more
 *  on the first deferred recheck; an enqueue later than this is not ours. */
const ENQUEUE_WINDOW_MS = 60_000;
/** UserPromptSubmit hooks defer the `user` record 5–15s past the dequeue. */
const RELEASE_GRACE_MS = 20_000;
/** First read reaches back before the write, to see what was queued already. */
const LOOKBACK_BYTES = 8 * 1024 * 1024;

export type ClaudeQueuedSubmitState = 'none' | 'queued' | 'absorbed';
export type ClaudeQueuedSubmitProbe = ((transcriptPath: string) => ClaudeQueuedSubmitState) & {
  dequeueAtMs(): number | undefined;
};

export function createClaudeQueuedSubmitProbe(options: {
  /** When the input was written; earlier enqueues belong to other inputs. */
  writtenAtMs: number;
  contentMatches: (content: string) => boolean;
}): ClaudeQueuedSubmitProbe {
  const { writtenAtMs, contentMatches } = options;
  let path: string | undefined;
  let offset = 0;
  let queue: Array<{ atMs: number; content?: string; maybeOurs: boolean }> = [];
  /** Textless items that left without saying which of them it was. */
  let unidentifiedLeft = 0;
  let turnEndedAtMs: number | undefined;
  let releasedAtMs: number | undefined;
  let dequeuedAtMs: number | undefined;
  let absorbed = false;

  // Claude drains its queue right after a turn ends. An item that outlives that
  // has no owner any more (its process was killed), so it must not hold others'
  // place in the order.
  const dropAbandoned = (nowMs: number): void => {
    if (turnEndedAtMs === undefined || nowMs - turnEndedAtMs < RELEASE_GRACE_MS) return;
    // An unresolved ambiguous leave means a textless item already left without
    // being attributable, so the mirror's count/order is not trustworthy. Do
    // not reset that accounting here: observe(enqueue) calls this BEFORE adding
    // the new enqueue, so a maybeOurs item that triggered this call may not be
    // in `queue` yet, and old peer ambiguity can later misattribute a peer
    // dequeue as ours. Keep the evidence; attributed dequeue/remove events
    // settle the mirror, and the worker's CLI_QUEUE_HOLD_MAX_MS cap bounds a
    // genuinely dead queue.
    if (unidentifiedLeft > 0) return;
    const endedAtMs = turnEndedAtMs;
    queue = queue.filter(item => item.atMs > endedAtMs);
    unidentifiedLeft = 0;
    turnEndedAtMs = undefined;
  };

  // Once as many left as are still listed, all of them are gone.
  const settleUnidentified = (atMs: number): void => {
    if (unidentifiedLeft === 0
      || unidentifiedLeft < queue.filter(item => item.content === undefined).length) return;
    if (queue.some(item => item.maybeOurs)) releasedAtMs = atMs;
    queue = queue.filter(item => item.content !== undefined);
    unidentifiedLeft = 0;
  };

  const observe = (event: any): void => {
    const atMs = Date.parse(event?.timestamp);
    if (!Number.isFinite(atMs)) return;
    if (event.type === 'system' && event.subtype === 'turn_duration') {
      dropAbandoned(atMs);
      turnEndedAtMs = atMs;
      return;
    }
    if (event.type !== 'queue-operation') return;
    dropAbandoned(atMs);
    const content = typeof event.content === 'string' && event.content ? event.content : undefined;
    if (event.operation === 'enqueue') {
      // An enqueue with content was already compared by the ordinary receipt check.
      const maybeOurs = content === undefined
        && atMs >= writtenAtMs && atMs <= writtenAtMs + ENQUEUE_WINDOW_MS;
      queue.push({ atMs, content, maybeOurs });
      return;
    }
    if (event.operation === 'popAll') {
      // The user took the whole queue back into the composer. This is not a
      // dequeue and must not leave decisive dequeue evidence behind.
      dequeuedAtMs = undefined;
      if (queue.some(item => item.maybeOurs)) releasedAtMs = atMs;
      queue = [];
      unidentifiedLeft = 0;
      return;
    }
    if (event.operation === 'remove') {
      // A remove/absorption is a different release operation. Do not let an
      // older dequeue timestamp outlive the latest ownership transition.
      dequeuedAtMs = undefined;
    }
    let index = 0;
    if (event.operation === 'dequeue') {
      turnEndedAtMs = undefined;
    } else {
      if (event.reason === 'absorbed_mid_turn' && content !== undefined
        && queue.some(item => item.maybeOurs) && contentMatches(content)) absorbed = true;
      index = content === undefined ? -1 : queue.findIndex(item => item.content === content);
      if (index < 0) {
        // Its enqueue had no text. With several of those the record does not say
        // which one left: dropping a guess could give up on ours too early.
        const textless = queue.filter(item => item.content === undefined);
        if (textless.length === 0) return;
        if (textless.length > 1) {
          unidentifiedLeft += 1;
          settleUnidentified(atMs);
          return;
        }
        index = queue.indexOf(textless[0]!);
      }
    }
    const [left] = queue.splice(index, 1);
    if (event.operation === 'dequeue' && left?.maybeOurs) dequeuedAtMs = atMs;
    if (left?.maybeOurs) releasedAtMs = atMs;
    settleUnidentified(atMs);
  };

  const readAppended = (transcriptPath: string): void => {
    const fd = openSync(transcriptPath, 'r');
    try {
      const size = fstatSync(fd).size;
      if (transcriptPath !== path) {
        path = transcriptPath;
        offset = Math.max(0, size - LOOKBACK_BYTES);
        queue = [];
        unidentifiedLeft = 0;
        turnEndedAtMs = undefined;
        releasedAtMs = undefined;
        dequeuedAtMs = undefined;
      }
      if (size === offset) return;
      const bytes = Buffer.alloc(size - offset);
      const read = readSync(fd, bytes, 0, bytes.length, offset);
      // Leave a half-written last line for the next look.
      const end = bytes.subarray(0, read).lastIndexOf(0x0a) + 1;
      offset += end;
      for (const line of bytes.toString('utf8', 0, end).split('\n')) {
        if (!line.includes('"queue-operation"') && !line.includes('"turn_duration"')) continue;
        try { observe(JSON.parse(line)); } catch { /* cut by the lookback */ }
      }
    } finally {
      closeSync(fd);
    }
  };

  const probe = (transcriptPath: string): ClaudeQueuedSubmitState => {
    try { readAppended(transcriptPath); } catch { return 'none'; }
    if (absorbed) return 'absorbed';
    const nowMs = Date.now();
    dropAbandoned(nowMs);
    const justReleased = releasedAtMs !== undefined && nowMs - releasedAtMs < RELEASE_GRACE_MS;
    return justReleased || queue.some(item => item.maybeOurs) ? 'queued' : 'none';
  };
  /** Actual dequeue evidence, exposed only once no potentially-owned item is
   * left. A peer's dequeue must not make a later rejection decisive for us. */
  return Object.assign(probe, {
    dequeueAtMs: () => (queue.some(item => item.maybeOurs) || unidentifiedLeft > 0
      ? undefined
      : dequeuedAtMs),
  });
}
