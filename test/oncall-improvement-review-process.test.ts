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
