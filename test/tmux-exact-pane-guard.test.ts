import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EXACT_TMUX_PANE_ACCEPTED,
  EXACT_TMUX_PANE_REFUSED,
  guardedTmuxPaneInputArgs,
  type ExactTmuxPaneInputOperation,
} from '../src/adapters/backend/tmux-exact-pane-guard.js';
import { TmuxPipeBackend } from '../src/adapters/backend/tmux-pipe-backend.js';
import { readLinuxBootIdentity, readProcessStartIdentity } from '../src/utils/process-identity.js';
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
    const birth = (value: string) => process.platform === 'linux' ? readProcessStartIdentity(Number(value)) ?? '0' : '0';
    return {
      version: 1, larkAppId: 'fixture', sessionId: 'fixture', bootId: readLinuxBootIdentity() ?? 'fixture-unix',
      route: { socketPath: socket, sessionName, serverPid: Number(server), serverStartTicks: birth(server), sessionId, paneId },
      relay: { pid: Number(pid), startTicks: birth(pid), device: '0', inode: '1',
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

  it('reads the recorded scrollback and refuses output from its replacement process', async () => {
    const showMarker = ['--', '/bin/sh', '-c', 'printf "%s\\n" "$1"; exec sleep 60', 'capture'];
    const pane = tmux('-f', '/dev/null', 'new-session', '-d', '-P', '-F', '#{pane_id}',
      '-s', 'fixture', ...showMarker, 'recorded pane');
    await vi.waitFor(() => expect(tmux('capture-pane', '-p', '-t', pane)).toContain('recorded pane'));
    const witness = witnessFor(pane);
    const backend = new TmuxPipeBackend('fixture', {
      ownsSession: true, isReattach: true, nativeStatusRelayWitness: witness,
    });
    expect(await backend.captureRecentText(5)).toEqual(['recorded pane']);

    tmux('respawn-pane', '-k', '-t', pane, ...showMarker, 'replacement pane');
    await vi.waitFor(() => expect(tmux('capture-pane', '-p', '-t', pane)).toContain('replacement pane'));
    expect(witnessFor(pane).relay.pid).not.toBe(witness.relay.pid);
    expect(await backend.captureRecentText(5)).toBeUndefined();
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

  it('reattaches, reads, resizes and sends exact bytes only to its recorded pane', async () => {
    const ready = join(directory, 'ready');
    const bytes = join(directory, 'bytes');
    const pane = tmux('-f', '/dev/null', 'new-session', '-d', '-P', '-F', '#{pane_id}',
      '-s', 'fixture', '--', '/bin/sh', '-c',
      'stty raw -echo && printf "recorded\r\n" && : > "$1" && exec cat > "$2"', 'capture', ready, bytes);
    await vi.waitFor(() => expect(existsSync(ready)).toBe(true));
    const witness = witnessFor(pane);
    const sibling = tmux('split-window', '-t', pane, '-P', '-F', '#{pane_id}', '--', 'sleep', '60');
    const backend = new TmuxPipeBackend('fixture', { ownsSession: true, isReattach: true, nativeStatusRelayWitness: witness });
    try {
      backend.spawn('', [], { cwd: directory, cols: 80, rows: 45, env: process.env });
      expect(read(pane, '#{pane_pipe}')).toBe('1');
      expect(read(sibling, '#{pane_pipe}')).toBe('0');
      expect(backend.isPaneAlive()).toBe(true);
      expect(backend.getChildPid()).toBe(witness.relay.pid);
      expect(backend.captureViewport()).toContain('recorded');
      expect(await backend.captureViewportAsync()).toContain('recorded');
      expect(backend.getPaneSize()).toEqual(await backend.getPaneSizeAsync());

      const literal = '中文 "quoted" #{} " ; $name ~ \u001b \u0040 back\\slash;';
      expect(backend.sendText(literal)).toBe(true);
      expect(backend.sendLines(['line1;', '行二'], 'C-j')).toBe(true);
      expect(backend.submitBracketedPaste('paste 中文')).toBe(true);
      const expected = Buffer.from(literal + 'line1;\n行二\x1b[200~paste 中文\x1b[201~\r');
      await vi.waitFor(() => expect(readFileSync(bytes)).toEqual(expected));
      backend.resize(90, 40);
      expect(read(pane, '#{window_width} #{window_height}')).toBe('90 40');

      tmux('respawn-pane', '-k', '-t', pane, '--', 'sleep', '60');
      expect(backend.isPaneAlive()).toBe(false);
      expect(backend.getChildPid()).toBeNull();
      expect(backend.captureViewport()).toBe('');
      expect(backend.sendText('stale input')).toBe(false);
      backend.destroySession();
      expect(read(pane, '#{pane_id}')).toBe(pane);
      expect(read(sibling, '#{pane_id}')).toBe(sibling);
    } finally {
      backend.kill();
    }
  });
  it('keeps a successor pipe attached and destroys only the owned session on explicit close', () => {
    const pane = startSession('fixture');
    const unrelated = startSession('unrelated');
    const witness = witnessFor(pane);
    const createBackend = () => new TmuxPipeBackend('fixture', {
      ownsSession: true, isReattach: true, nativeStatusRelayWitness: witness,
    });
    const first = createBackend();
    const second = createBackend();
    const opts = { cwd: directory, cols: 80, rows: 24, env: process.env };
    try {
      first.spawn('', [], opts);
      second.spawn('', [], opts);
      expect(read(pane, '#{pane_pipe}')).toBe('1');
      first.kill();
      expect(read(pane, '#{pane_pipe}')).toBe('1');
      second.destroySession();
      expect(read(pane, '#{pane_id}')).toBe('');
      expect(read(unrelated, '#{pane_id}')).toBe(unrelated);
    } finally {
      first.kill();
      second.kill();
    }
  });

});
