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
