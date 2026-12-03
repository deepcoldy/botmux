import { describe, expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import { createSafeLogSink, type LogWritableStream } from '../src/utils/logger-sink.js';

const withCode = (code: string): NodeJS.ErrnoException =>
  Object.assign(new Error(`write ${code}`), { code });

/** Fake writable stream: records chunks and can emulate sync write throws. */
class FakeLogStream extends EventEmitter implements LogWritableStream {
  readonly chunks: string[] = [];
  writeCalls = 0;
  throwOnWrite: NodeJS.ErrnoException | undefined;

  write(chunk: string): boolean {
    this.writeCalls += 1;
    if (this.throwOnWrite) throw this.throwOnWrite;
    this.chunks.push(chunk);
    return true;
  }
}

/** Mutable clock so backoff windows are deterministic without fake timers. */
function clock(start = 1_000) {
  let now = start;
  return {
    now: () => now,
    advance(ms: number) {
      now += ms;
    },
  };
}

describe('createSafeLogSink normal writes', () => {
  it('forwards every chunk to the underlying stream unchanged', () => {
    const stream = new FakeLogStream();
    const sink = createSafeLogSink(stream, { writeEmergency: () => {} });

    sink.write('[INFO] one\n');
    sink.write('[ERROR] two\n');

    expect(stream.chunks).toEqual(['[INFO] one\n', '[ERROR] two\n']);
    expect(stream.writeCalls).toBe(2);
    expect(sink.droppedCount()).toBe(0);
    expect(sink.failureCount()).toBe(0);
  });

  it('attaches its error listener lazily on the first write and exactly once', () => {
    const stream = new FakeLogStream();
    const sink = createSafeLogSink(stream, { writeEmergency: () => {} });
    // Construction (module-level logger sinks, or importing the bundled
    // workflow-core runtime into a host) must not install a stream listener
    // before the sink has written anything.
    expect(stream.listenerCount('error')).toBe(0);

    sink.write('first\n');
    expect(stream.listenerCount('error')).toBe(1);

    sink.write('second\n');
    expect(stream.listenerCount('error')).toBe(1);
  });
});

describe('createSafeLogSink async stream errors (issue #4491)', () => {
  it('contains ENOSPC error events, backs off, and drops writes inside the window', () => {
    const stream = new FakeLogStream();
    const clk = clock();
    const notices: string[] = [];
    const sink = createSafeLogSink(stream, {
      name: 'stderr',
      baseBackoffMs: 100,
      maxBackoffMs: 1_000,
      noticeIntervalMs: 1_000,
      now: clk.now,
      writeEmergency: msg => notices.push(msg),
    });

    sink.write('before-failure\n');
    expect(stream.writeCalls).toBe(1);

    // The failure arrives asynchronously as an 'error' event; emitting must not
    // throw (a throwing listener is what escalates to uncaughtException).
    expect(() => stream.emit('error', withCode('ENOSPC'))).not.toThrow();
    expect(sink.failureCount()).toBe(1);

    // Inside the backoff window writes are short-circuited (no failing syscall
    // storm) and counted as dropped.
    sink.write('dropped-1\n');
    sink.write('dropped-2\n');
    expect(sink.droppedCount()).toBe(2);
    expect(stream.writeCalls).toBe(1);
    expect(stream.chunks).toEqual(['before-failure\n']);

    // The emergency notice names the sink and code and is emitted via the
    // injected raw writer (never via the logger or the broken stream).
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('logger stderr sink write failed (ENOSPC)');

    // Still inside the window after a partial advance.
    clk.advance(50);
    sink.write('still-dropped\n');
    expect(sink.droppedCount()).toBe(3);
    expect(stream.writeCalls).toBe(1);

    // After the window one probe write is admitted; a healthy probe resumes.
    clk.advance(60);
    sink.write('probe-after-backoff\n');
    expect(stream.writeCalls).toBe(2);
    expect(stream.chunks).toContain('probe-after-backoff\n');

    // Subsequent writes flow normally again.
    sink.write('resumed\n');
    expect(stream.writeCalls).toBe(3);
    expect(sink.droppedCount()).toBe(3);
  });

  it('doubles the backoff ladder when a probe fails again', () => {
    const stream = new FakeLogStream();
    const clk = clock();
    const sink = createSafeLogSink(stream, {
      baseBackoffMs: 100,
      maxBackoffMs: 1_000,
      noticeIntervalMs: 10_000,
      now: clk.now,
      writeEmergency: () => {},
    });

    // The lazy listener is attached by the first sink write; in production
    // error events only arrive after a write anyway.
    sink.write('prime');
    expect(stream.writeCalls).toBe(1);

    stream.emit('error', withCode('EIO')); // arm 100ms
    clk.advance(101);
    sink.write('probe-1'); // admitted; fake stream accepts, but...
    expect(stream.writeCalls).toBe(2);
    // The probe's failure arrives as another async error after the write.
    stream.emit('error', withCode('EIO')); // re-arm: ladder doubles to 200ms

    clk.advance(150); // still inside the 200ms window
    sink.write('dropped');
    expect(stream.writeCalls).toBe(2); // prime + probe-1 reached the stream
    expect(sink.droppedCount()).toBe(1);

    clk.advance(60); // past 200ms
    sink.write('probe-2');
    expect(stream.writeCalls).toBe(3);
  });

  it('throttles repeated emergency notices for a burst of errors', () => {
    const stream = new FakeLogStream();
    const clk = clock();
    const notices: string[] = [];
    const sink = createSafeLogSink(stream, {
      baseBackoffMs: 100,
      noticeIntervalMs: 1_000,
      now: clk.now,
      writeEmergency: msg => notices.push(msg),
    });

    sink.write('prime'); // attaches the lazy error listener
    stream.emit('error', withCode('ENOSPC'));
    stream.emit('error', withCode('ENOSPC'));
    stream.emit('error', withCode('ENOSPC'));
    expect(notices).toHaveLength(1);
    expect(sink.failureCount()).toBe(3);

    // After the notice interval a new failure episode may notify again.
    clk.advance(1_001);
    stream.emit('error', withCode('ENOSPC'));
    expect(notices).toHaveLength(2);
  });

  it('does not break containment when the emergency writer itself throws', () => {
    const stream = new FakeLogStream();
    const sink = createSafeLogSink(stream, {
      now: () => 1_000,
      writeEmergency: () => {
        throw new Error('writeSync(2) also fails: /dev/full');
      },
    });

    sink.write('prime'); // attaches the lazy error listener
    expect(() => stream.emit('error', withCode('ENOSPC'))).not.toThrow();
    expect(sink.failureCount()).toBe(1);
    // The sink remains usable for drop accounting.
    sink.write('after-notice-failure');
    expect(sink.droppedCount()).toBe(1);
  });
});

describe('createSafeLogSink synchronous write failures', () => {
  it('contains a classified synchronous throw from stream.write', () => {
    const stream = new FakeLogStream();
    stream.throwOnWrite = withCode('ENOSPC');
    const sink = createSafeLogSink(stream, {
      baseBackoffMs: 10_000,
      now: () => 1_000,
      writeEmergency: () => {},
    });

    // logger.* must not propagate a sink failure into the caller's try-less path.
    expect(() => sink.write('boom')).not.toThrow();
    expect(sink.failureCount()).toBe(1);

    // The sink is now backed off: later writes are dropped without calling write.
    sink.write('later');
    expect(stream.writeCalls).toBe(1); // the single throwing call
    expect(sink.droppedCount()).toBe(1);
  });

  it('re-throws a non-classified synchronous write error to preserve escalation', () => {
    const stream = new FakeLogStream();
    stream.throwOnWrite = withCode('ENOENT');
    const sink = createSafeLogSink(stream, { writeEmergency: () => {} });

    expect(() => sink.write('boom')).toThrow('write ENOENT');
    expect(sink.failureCount()).toBe(0);
  });
});

describe('createSafeLogSink non-sink async errors', () => {
  it('stays cooperative for unrelated codes and never breaks a host handler', () => {
    const stream = new FakeLogStream();
    const hostCodes: string[] = [];
    // A host/library owner may already handle the stream's error events
    // (e.g. the bundled workflow-core runtime embedded in another process).
    stream.on('error', err => hostCodes.push((err as NodeJS.ErrnoException).code ?? ''));
    const sink = createSafeLogSink(stream, { writeEmergency: () => {} });
    sink.write('prime'); // attaches the sink listener after the host handler
    expect(stream.listenerCount('error')).toBe(2);

    // With a sibling listener present the sink must not throw inside
    // EventEmitter dispatch (which would abort past the host handler).
    expect(() => stream.emit('error', withCode('ENOENT'))).not.toThrow();
    expect(() => stream.emit('error', withCode('EAGAIN'))).not.toThrow();
    expect(hostCodes).toEqual(['ENOENT', 'EAGAIN']);
    expect(sink.failureCount()).toBe(0); // unrelated codes are not contained failures
  });

  it('re-throws unrelated codes when it is the sole error listener (default escalation)', () => {
    const stream = new FakeLogStream();
    const sink = createSafeLogSink(stream, { writeEmergency: () => {} });
    sink.write('prime'); // attaches the lazy sink listener
    expect(stream.listenerCount('error')).toBe(1);
    // With no host handler or stdio guard sibling, returning would silently
    // swallow the error (the listener replaces Node's zero-listener throw);
    // the sink must re-throw to preserve the pre-PR RC=1 escalation.
    expect(() => stream.emit('error', withCode('ENOENT'))).toThrow('write ENOENT');
    expect(() => stream.emit('error', withCode('EAGAIN'))).toThrow('write EAGAIN');
  });
});
