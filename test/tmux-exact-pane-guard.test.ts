import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EXACT_TMUX_PANE_ACCEPTED,
  EXACT_TMUX_PANE_REFUSED,
  guardedTmuxPaneInputArgs,
  type ExactTmuxPaneInputOperation,
} from '../src/adapters/backend/tmux-exact-pane-guard.js';
import type { NativeStatusRelayWitness } from '../src/types.js';

const version = spawnSync('tmux', ['-V'], { encoding: 'utf8' }).stdout?.match(/^tmux (\d+)\.(\d+)/);
const hasTmux = !!version && (Number(version[1]) > 3 || (version[1] === '3' && Number(version[2]) >= 2));

describe.skipIf(!hasTmux)('tmux exact-pane queue guard', () => {
  let directory: string;
  let socket: string;
  const tmux = (...args: string[]) => execFileSync('tmux', ['-S', socket, ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 2500,
  }).trim();
  const startSession = (session: string) => tmux('-f', '/dev/null', 'new-session', '-d', '-P', '-F', '#{pane_id}',
    '-s', session, '--', 'sleep', '60');
  const run = (witness: NativeStatusRelayWitness, op: ExactTmuxPaneInputOperation = 'disable') => {
    const args = guardedTmuxPaneInputArgs(witness, op);
    if (!args) throw new Error('fixture witness malformed');
    return execFileSync('tmux', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 2500 }).trim();
  };
  const read = (pane: string, format: string) => tmux('display-message', '-p', '-t', pane, format);
  const witnessFor = (pane: string): NativeStatusRelayWitness => {
    const [server, sessionId, paneId, pid, sessionName] = read(
      pane, '#{pid}|#{session_id}|#{pane_id}|#{pane_pid}|#{session_name}',
    ).split('|');
    return {
      version: 1, larkAppId: 'fixture', sessionId: 'fixture', bootId: 'synthetic-tmux-route-only',
      route: { socketPath: socket, sessionName, serverPid: Number(server), serverStartTicks: '1', sessionId, paneId },
      relay: { pid: Number(pid), startTicks: '2', device: '0', inode: '1',
        sha256: 'a'.repeat(64), launchPlanDigest: 'b'.repeat(64), launchNonceDigest: 'c'.repeat(64) },
    };
  };

  beforeEach(() => {
    const root = process.env.TMUX_TMPDIR;
    if (!root) throw new Error('tmux test fence is required');
    directory = realpathSync(mkdtempSync(join(root, 'exact-')));
    socket = join(directory, 'sock');
  });
  afterEach(() => {
    if (socket) spawnSync('tmux', ['-S', socket, '-N', 'kill-server'], { stdio: 'ignore', timeout: 2500 });
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  it('controls the recorded pane after a split selects its sibling', () => {
    const pane = startSession('fixture');
    const witness = witnessFor(pane);
    const sibling = tmux('split-window', '-t', pane, '-P', '-F', '#{pane_id}', '--', 'sleep', '60');
    expect(read('fixture', '#{pane_id}')).toBe(sibling);
    expect(run(witness)).toBe(EXACT_TMUX_PANE_ACCEPTED);
    expect(read(pane, '#{pane_input_off}')).toBe('1');
    expect(read(sibling, '#{pane_input_off}')).toBe('0');
    expect(run(witness, 'enable')).toBe(EXACT_TMUX_PANE_ACCEPTED);
    expect(read(pane, '#{pane_input_off}')).toBe('0');
  });

  it('refuses the same pane when its process was replaced', () => {
    const pane = startSession('fixture');
    const witness = witnessFor(pane);
    tmux('respawn-pane', '-k', '-t', pane, '--', 'sleep', '60');
    expect(witnessFor(pane).relay.pid).not.toBe(witness.relay.pid);
    expect(run(witness)).toBe(EXACT_TMUX_PANE_REFUSED);
    expect(read(pane, '#{pane_input_off}')).toBe('0');
  });

  it('refuses the same process after its pane moves to a different tmux session', () => {
    const pane = startSession('fixture');
    const witness = witnessFor(pane);
    const other = startSession('other');
    tmux('join-pane', '-s', pane, '-t', other);
    const moved = witnessFor(pane);
    expect(moved.relay.pid).toBe(witness.relay.pid);
    expect(moved.route.sessionId).not.toBe(witness.route.sessionId);
    expect(run(witness)).toBe(EXACT_TMUX_PANE_REFUSED);
    expect(read(pane, '#{pane_input_off}')).toBe('0');
  });

  it('refuses a retained dead pane and a mismatched server', async () => {
    const pane = startSession('fixture');
    const live = witnessFor(pane);
    expect(run({ ...live, route: { ...live.route, serverPid: live.route.serverPid + 1 } })).toBe(EXACT_TMUX_PANE_REFUSED);
    expect(read(pane, '#{pane_input_off}')).toBe('0');
    tmux('set-option', '-t', 'fixture', 'remain-on-exit', 'on');
    tmux('send-keys', '-t', pane, 'C-c');
    await vi.waitFor(() => expect(read(pane, '#{pane_dead}')).toBe('1'));
    // A retained corpse may no longer have a positive pane_pid. Use the
    // saved live tuple, as a worker would after its proof has gone stale.
    expect(run(live)).toBe(EXACT_TMUX_PANE_REFUSED);
  });

  it('rejects identities that could inject syntax into the server command', () => {
    const witness = witnessFor(startSession('fixture'));
    for (const route of [
      { ...witness.route, paneId: '%0 ; new-session' },
      { ...witness.route, sessionId: '$0},1' },
      { ...witness.route, socketPath: 'relative/socket' },
      { ...witness.route, socketPath: socket + '\0next' },
    ]) {
      expect(guardedTmuxPaneInputArgs({ ...witness, route }, 'disable')).toBeUndefined();
    }
    expect(guardedTmuxPaneInputArgs(witness, 'disable ; new-session' as ExactTmuxPaneInputOperation)).toBeUndefined();
  });
});
