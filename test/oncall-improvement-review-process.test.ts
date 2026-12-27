import { getEventListeners } from 'node:events';
import { expect, it, vi } from 'vitest';
import { runNative } from '../src/services/oncall-improvement/review-process.js';

const signal = new AbortController().signal;

it.skipIf(process.platform === 'win32')('delivers credential input on fd 5 beside the seccomp descriptor', async () => {
  await expect(runNative('/bin/sh', ['-c', '/bin/cat <&5'], '', signal, { inputFile: 'fixture-credential' }))
    .resolves.toBe('fixture-credential');
});

it.skipIf(process.platform === 'win32')('keeps the stable error code and logs only a trusted bwrap startup diagnostic', async () => {
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await expect(runNative('/bin/sh', ['-c',
      "printf '%s\\n' 'bwrap: Unknown option --disable-userns' '{\"access_token\":\"opaque-json-credential\"}' 'Authorization: Bearer opaque-bearer-credential' 'token=DO_NOT_USE_REAL_VALUE' >&2; exit 1",
    ], '', signal)).rejects.toThrow('isolated_cli_failed');
    const logs = consoleError.mock.calls.map(call => call.join(' ')).join('\n');
    expect(logs).toContain('bwrap: Unknown option --disable-userns');
    expect(logs).not.toContain('opaque-json-credential');
    expect(logs).not.toContain('opaque-bearer-credential');
    expect(logs).not.toContain('DO_NOT_USE_REAL_VALUE');
    expect(logs).not.toContain('access_token');
    expect(logs).not.toContain('Authorization');
  } finally {
    consoleError.mockRestore();
  }
});

it.skipIf(process.platform === 'win32')('logs an executable launch failure without changing isolated_cli_unavailable', async () => {
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const missing = `/tmp/botmux-missing-${process.pid}-${Date.now()}`;
    await expect(runNative(missing, [], '', signal)).rejects.toThrow('isolated_cli_unavailable');
    const logs = consoleError.mock.calls.map(call => call.join(' ')).join('\n');
    expect(logs).toContain('launch failed');
    expect(logs).toContain('ENOENT');
  } finally {
    consoleError.mockRestore();
  }
});

it.skipIf(process.platform === 'win32')('settles promptly when a detached grandchild keeps the stderr pipe open', async () => {
  const signal = new AbortController().signal;
  // The main command exits at once; the grandchild closes stdin/stdout but keeps
  // stderr (the diagnostic pipe) open for 1200ms. Settlement must not wait on it.
  const command = "echo done; (sleep 1.2 0</dev/null 1>/dev/null &)";
  const started = Date.now();
  const output = await runNative('/bin/sh', ['-c', command], '', signal, undefined,
    { cwd: '/tmp', env: { ...process.env } });
  expect(output).toBe('done\n');
  expect(Date.now() - started).toBeLessThan(800);
});

it.skipIf(process.platform === 'win32')('still records the trusted bwrap diagnostic when a grandchild holds stderr open', async () => {
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  const signal = new AbortController().signal;
  try {
    const command = "printf '%s\\n' 'bwrap: Unknown option --disable-userns' '{\"access_token\":\"opaque-secret\"}' >&2; "
      + "(sleep 1.2 0</dev/null 1>/dev/null &); exit 1";
    await expect(runNative('/bin/sh', ['-c', command], '', signal, undefined,
      { cwd: '/tmp', env: { ...process.env } })).rejects.toThrow('isolated_cli_failed');
    const logs = consoleError.mock.calls.map(call => call.join(' ')).join('\n');
    expect(logs).toContain('bwrap: Unknown option --disable-userns');
    expect(logs).not.toContain('opaque-secret');
  } finally {
    consoleError.mockRestore();
  }
});

it.skipIf(process.platform === 'win32')('rejects with analyzer_output_too_large without triggering reportFailure or leaking abort listeners', async () => {
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  const answer = vi.fn((output: string) => output);
  const controller = new AbortController();
  try {
    // Emit multiple chunks exceeding maxOutputBytes so post-rejection chunks and
    // the SIGKILL close event both arrive; neither may log a failure or invoke answer.
    const script = [
      "const chunk = 'x'.repeat(256);",
      'let count = 0;',
      'const timer = setInterval(() => {',
      '  process.stdout.write(chunk);',
      '  if (++count >= 20) clearInterval(timer);',
      '}, 5);',
    ].join(' ');
    await expect(runNative(process.execPath, ['-e', script], '', controller.signal, undefined, {
      cwd: '/tmp',
      env: { ...process.env },
      maxOutputBytes: 512,
      answer,
    })).rejects.toThrow('analyzer_output_too_large');
    // Allow the killed child's close event to fire and verify settlement stayed idempotent.
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(consoleError).not.toHaveBeenCalled();
    expect(answer).not.toHaveBeenCalled();
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  } finally {
    consoleError.mockRestore();
  }
});

it.skipIf(process.platform === 'win32')('does not leak abort listeners on a long-lived signal after spawn ENOENT failures', async () => {
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  const controller = new AbortController();
  try {
    for (let i = 0; i < 4; i++) {
      const missing = `/tmp/botmux-missing-leak-${process.pid}-${Date.now()}-${i}`;
      await expect(runNative(missing, [], '', controller.signal, undefined, {
        cwd: '/tmp',
        env: { ...process.env },
      })).rejects.toThrow('isolated_cli_unavailable');
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    }
    const missingNoOpts = `/tmp/botmux-missing-no-opts-${process.pid}-${Date.now()}`;
    await expect(runNative(missingNoOpts, [], '', controller.signal)).rejects.toThrow('isolated_cli_unavailable');
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  } finally {
    consoleError.mockRestore();
  }
});

it.skipIf(process.platform === 'win32')('fails fast on a pre-aborted signal without spawning or leaving listeners', async () => {
  const controller = new AbortController();
  const reason = new Error('pre_aborted_review');
  controller.abort(reason);
  const started = Date.now();
  await expect(runNative('/bin/sh', ['-c', 'sleep 5; echo never'], '', controller.signal, undefined, {
    cwd: '/tmp',
    env: { ...process.env },
  })).rejects.toBe(reason);
  expect(Date.now() - started).toBeLessThan(300);
  expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);

  const defaultAborted = new AbortController();
  defaultAborted.abort();
  await expect(runNative('/bin/sh', ['-c', 'sleep 5'], '', defaultAborted.signal)).rejects.toThrow();
  expect(getEventListeners(defaultAborted.signal, 'abort')).toHaveLength(0);
});

it.skipIf(process.platform === 'win32')('aborts an in-flight process cleanly with signal.reason and zero leftover listeners', async () => {
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  const controller = new AbortController();
  const reason = new Error('mid_flight_abort');
  try {
    const running = runNative('/bin/sh', ['-c', 'sleep 5'], '', controller.signal, undefined, {
      cwd: '/tmp',
      env: { ...process.env },
    });
    setTimeout(() => controller.abort(reason), 30);
    const started = Date.now();
    await expect(running).rejects.toBe(reason);
    expect(Date.now() - started).toBeLessThan(800);
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(consoleError).not.toHaveBeenCalled();
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  } finally {
    consoleError.mockRestore();
  }
});

it.skipIf(process.platform === 'win32')('counts multi-chunk UTF-8 output bytes accurately at exact maxOutputBytes boundaries', async () => {
  // '中' (3 bytes x 3 = 9) + '🚀' (4 bytes) = 13 UTF-8 bytes (only 5 UTF-16 code units).
  // Split across chunks including a mid-codepoint split of '中' (0xe4 0xb8 | 0xad).
  const script = [
    'const parts = [',
    '  Buffer.from([0xe4, 0xb8]),',
    '  Buffer.from([0xad, 0xe4, 0xb8, 0xad]),',
    "  Buffer.from('中', 'utf8'),",
    "  Buffer.from('🚀', 'utf8'),",
    '];',
    'let i = 0;',
    'const writeNext = () => {',
    '  if (i >= parts.length) return;',
    '  process.stdout.write(parts[i++]);',
    '  setTimeout(writeNext, 5);',
    '};',
    'writeNext();',
  ].join(' ');
  const exactSignal = new AbortController();
  const exact = await runNative(process.execPath, ['-e', script], '', exactSignal.signal, undefined, {
    cwd: '/tmp',
    env: { ...process.env },
    maxOutputBytes: 13,
  });
  expect(exact).toBe('中中中🚀');
  expect(Buffer.byteLength(exact, 'utf8')).toBe(13);
  expect(getEventListeners(exactSignal.signal, 'abort')).toHaveLength(0);

  const overSignal = new AbortController();
  await expect(runNative(process.execPath, ['-e', script], '', overSignal.signal, undefined, {
    cwd: '/tmp',
    env: { ...process.env },
    maxOutputBytes: 12,
  })).rejects.toThrow('analyzer_output_too_large');
  expect(getEventListeners(overSignal.signal, 'abort')).toHaveLength(0);

  // Sensitive mode combines stdout + stderr byte budgets incrementally.
  const sensitiveScript = [
    "process.stdout.write(Buffer.from('中中', 'utf8'));",
    "setTimeout(() => process.stderr.write(Buffer.from('文文', 'utf8')), 5);",
  ].join(' ');
  const okSensitive = await runNative(process.execPath, ['-e', sensitiveScript], '', new AbortController().signal, undefined, {
    cwd: '/tmp',
    env: { ...process.env },
    maxOutputBytes: 12,
    sensitive: true,
  });
  expect(okSensitive).toBe('中中');

  await expect(runNative(process.execPath, ['-e', sensitiveScript], '', new AbortController().signal, undefined, {
    cwd: '/tmp',
    env: { ...process.env },
    maxOutputBytes: 11,
    sensitive: true,
  })).rejects.toThrow('analyzer_output_too_large');
});

it.skipIf(process.platform === 'win32')('measures chunk byte length incrementally in O(N) instead of rescanning full stdout', async () => {
  const originalByteLength = Buffer.byteLength;
  let scannedBytes = 0;
  let chunkCalls = 0;
  const spy = vi.spyOn(Buffer, 'byteLength').mockImplementation(((value: any, encoding?: any) => {
    const size = originalByteLength(value, encoding);
    if (typeof value === 'string' && value.length > 0 && /^~+$/.test(value)) {
      scannedBytes += size;
      chunkCalls += 1;
    }
    return size;
  }) as typeof Buffer.byteLength);
  try {
    // Write 12 distinct 512-byte chunks spaced across ticks (total 6144 bytes).
    // O(N) incremental counting scans 6144 bytes total; O(N^2) rescanning scans strictly more as soon as >=2 chunks arrive.
    const script = [
      "const chunk = '~'.repeat(512);",
      'let sent = 0;',
      'const send = () => {',
      '  process.stdout.write(chunk);',
      '  if (++sent < 12) setTimeout(send, 5);',
      '};',
      'send();',
    ].join(' ');
    const output = await runNative(process.execPath, ['-e', script], '', new AbortController().signal, undefined, {
      cwd: '/tmp',
      env: { ...process.env },
      maxOutputBytes: 16_384,
    });
    expect(output).toHaveLength(12 * 512);
    expect(chunkCalls).toBeGreaterThanOrEqual(2);
    expect(scannedBytes).toBe(12 * 512);
  } finally {
    spy.mockRestore();
  }
});
