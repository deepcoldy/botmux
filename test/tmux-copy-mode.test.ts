/**
 * Regression tests for tmux copy-mode swallowing botmux input.
 *
 * When a pane is in copy-mode, `tmux send-keys` is handled by tmux itself
 * instead of the CLI running in the pane. TmuxPipeBackend must cancel
 * copy-mode before forwarding chat input.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('node:child_process', () => ({
  execSync: vi.fn(),
  execFileSync: vi.fn(),
  spawnSync: vi.fn(),
}));

vi.mock('../src/utils/pty.js', () => ({
  spawn: vi.fn(),
}));

import { execFileSync } from 'node:child_process';
import { TmuxPipeBackend } from '../src/adapters/backend/tmux-pipe-backend.js';

const mockedExecFileSync = vi.mocked(execFileSync);

/** The read before every write: liveness fields + `#{pane_in_mode}`, in one
 *  display-message (a live pane `%1`, not dead, server pid 111). */
const WRITE_CHECK_FORMAT = '#{pane_id}:#{pane_dead}:#{pane_dead_status}:#{pane_pid}:#{pid}:#{pane_in_mode}';

function mockPaneMode(mode: '0' | '1') {
  mockedExecFileSync.mockImplementation((cmd: any, args: any[]) => {
    if (cmd === 'tmux' && args.includes('display-message')) {
      return `%1:0::4242:111:${mode}\n` as any;
    }
    return Buffer.from('') as any;
  });
}

function tmuxCalls() {
  return mockedExecFileSync.mock.calls.map(call => call[1] as string[]);
}

function isCopyModeProbe(args: string[]) {
  return args.includes('display-message') && args.includes(WRITE_CHECK_FORMAT);
}

function isCopyModeCancel(args: string[]) {
  return args.includes('send-keys') && args.includes('-X') && args.includes('cancel');
}

beforeEach(() => {
  mockedExecFileSync.mockReset();
  mockPaneMode('0');
});

describe('TmuxPipeBackend copy-mode guard', () => {
  it('cancels copy-mode before sendSpecialKeys forwards input', () => {
    mockPaneMode('1');
    const be = new TmuxPipeBackend('0:2.0');

    be.sendSpecialKeys('Enter');

    const calls = tmuxCalls();
    expect(calls[0]).toEqual(['display-message', '-p', '-t', '0:2.0', WRITE_CHECK_FORMAT]);
    expect(calls[1]).toEqual(['send-keys', '-t', '0:2.0', '-X', 'cancel']);
    expect(calls[2]).toEqual(['send-keys', '-t', '0:2.0', 'Enter']);
  });

  it('does not cancel copy-mode when the adopted pane is already in normal mode', () => {
    const be = new TmuxPipeBackend('1:3.0');

    be.sendText('hello');

    const calls = tmuxCalls();
    expect(calls.some(isCopyModeProbe)).toBe(true);
    expect(calls.some(isCopyModeCancel)).toBe(false);
    expect(calls.at(-1)).toEqual(['send-keys', '-t', '1:3.0', '-l', '--', 'hello']);
  });

  it('still pastes input if the copy-mode probe fails', () => {
    mockedExecFileSync.mockImplementation((cmd: any, args: any[]) => {
      if (cmd === 'tmux' && args.includes('display-message')) {
        throw new Error('tmux server unavailable');
      }
      return Buffer.from('') as any;
    });
    const be = new TmuxPipeBackend('2:1.0');

    be.pasteText('multi\nline');

    const calls = tmuxCalls();
    expect(calls.some(args => args.includes('load-buffer'))).toBe(true);
    // The paste runs as the dead-pane-guarded if-shell branch.
    expect(calls.some(args => args.some(arg => arg.startsWith('"paste-buffer"')))).toBe(true);
  });
});
