import { describe, expect, it } from 'vitest';
import { canBindDeferredRelayPayload, unwrapBotmuxLaunchLayers } from '../src/core/launch-layers.js';
import { isProgramStatusRelayArgv, nativeRelayArgv } from '../src/core/program-status-relay-launch.js';
import { sessionScopePayloadPid, wrapCommandInSessionScope } from '../src/core/session-scope.js';

// A synthetic /proc. The argv come from the real wrappers, so a change to the
// scope supervisor's or the relay's command line shape shows up here.
const RELAY_ARGV = ['/usr/bin/node', '/opt/botmux/dist/program-status-relay.js', 'a'.repeat(64), '/tmp/botmux-psr-x/plan.json'];
const NATIVE_ARGV = nativeRelayArgv('b'.repeat(64), '/tmp/space here/botmux-psr-x/plan.json')!;
const SCOPE_ARGV = wrapCommandInSessionScope('6b50f4a4-3392-43df-837b-02261f498b43', '/root/.local/bin/claude', ['--resume', 'x'],
  undefined, { cleanupSupported: true, memoryControllerSupported: false }, {}, undefined, { shared: true, basis: 'initial-namespace', namespace: 'pid:[4026531836]' }).args;
const CLAUDE_ARGV = ['/root/.local/bin/claude', '--resume', 'x'];

interface Proc { argv: string[]; children?: number[]; comm?: string; zombie?: boolean; nativeRelayImage?: true }

function walk(table: Record<number, Proc>, pane: number, relay = true) {
  const proc = (pid: number): Proc | undefined => table[pid];
  return unwrapBotmuxLaunchLayers(pane, {
    relay,
    probes: {
      readCmdline: pid => proc(pid)?.argv ?? [],
      childrenOf: pid => proc(pid)?.children ?? [],
      commOf: pid => proc(pid)?.comm,
      isZombie: pid => proc(pid)?.zombie === true,
      isNativeStatusRelay: pid => proc(pid)?.nativeRelayImage === true,
      scopePayloadOf: pid => sessionScopePayloadPid(pid, {
        platform: 'linux',
        readFile: path => {
          const pid = Number(path.split('/')[2]);
          const p = proc(pid);
          if (!p) throw new Error('process gone');
          if (path.endsWith('/stat')) return `${pid} (${p.comm ?? 'x'}) ${p.zombie ? 'Z' : 'S'} 1 1 1`;
          return path.endsWith('/cmdline') ? `${p.argv.join('\0')}\0` : `${(p.children ?? []).join(' ')} `;
        },
      }),
    },
  });
}

describe('unwrapBotmuxLaunchLayers', () => {
  it('unwraps relay → scope supervisor → Claude, outermost first', () => {
    expect(walk({
      100: { argv: RELAY_ARGV, children: [150] },
      150: { argv: SCOPE_ARGV, children: [175], comm: 'sh' },
      175: { argv: CLAUDE_ARGV, comm: 'claude' },
    }, 100)).toEqual({ pid: 175, layers: ['program-status-relay', 'session-scope'], chain: [100, 150, 175] });
  });

  it('unwraps an authenticated native relay while rejecting the same argv without a mapped image', () => {
    const child = { argv: CLAUDE_ARGV, comm: 'claude' };
    expect(walk({ 100: { argv: NATIVE_ARGV, children: [150], nativeRelayImage: true }, 150: child }, 100))
      .toEqual({ pid: 150, layers: ['program-status-relay'], chain: [100, 150], nativeRelay: 'verified' });
    expect(walk({ 100: { argv: NATIVE_ARGV, children: [150] }, 150: child }, 100))
      .toEqual({ pid: 100, layers: [], chain: [100], nativeRelay: 'unverified' });
  });

  it('retains the legacy relay shape on rollback and reserves future or malformed native forms', () => {
    expect(NATIVE_ARGV).toEqual(['botmux-program-status-relay-native-v1', '__program-status-relay',
      'b'.repeat(64), '/tmp/space here/botmux-psr-x/plan.json']);
    expect(isProgramStatusRelayArgv(NATIVE_ARGV, '/opt/botmux-old')).toBe(true);
    expect(isProgramStatusRelayArgv(NATIVE_ARGV.join(' ').split(' '), '/opt/botmux-old')).toBe(true);
    const future = NATIVE_ARGV.with(0, '/tmp/botmux-program-status-relay-native-v2');
    expect(isProgramStatusRelayArgv(future, '/opt/botmux-old')).toBe(true);
    for (const argv of [future, [...NATIVE_ARGV, '--extra'], [NATIVE_ARGV[0], 'malformed']]) {
      expect(walk({ 100: { argv, children: [150], nativeRelayImage: true } }, 100))
        .toEqual({ pid: 100, layers: [], chain: [100], nativeRelay: 'unverified' });
    }
  });

  it('waits for an actual verified payload and keeps a witnessed native pane out of the JS fallback', () => {
    const child = { argv: CLAUDE_ARGV, comm: 'claude' };
    const none = walk({ 100: { argv: ['/bin/sh'] } }, 100);
    const legacy = walk({ 100: { argv: RELAY_ARGV, children: [150] }, 150: child }, 100);
    const unverified = walk({ 100: { argv: NATIVE_ARGV, children: [150] } }, 100);
    const missingChild = walk({ 100: { argv: NATIVE_ARGV, nativeRelayImage: true } }, 100);
    const verified = walk({ 100: { argv: NATIVE_ARGV, children: [150], nativeRelayImage: true }, 150: child }, 100);
    expect(canBindDeferredRelayPayload(none, false, 1)).toBe(false);
    expect(canBindDeferredRelayPayload(legacy, false, 1)).toBe(true);
    expect(canBindDeferredRelayPayload(legacy, true, 0)).toBe(false);
    expect(canBindDeferredRelayPayload(unverified, true, 0)).toBe(false);
    expect(canBindDeferredRelayPayload(missingChild, true, 0)).toBe(false);
    expect(canBindDeferredRelayPayload(verified, true, 2)).toBe(false);
    expect(canBindDeferredRelayPayload(verified, true, 0)).toBe(true);
  });

  it('unwraps past an unreaped zombie the pane\'s login shell left under the relay', () => {
    // A login shell ran an rc hook in the background (autojump) and then
    // exec'd into the relay, which never reaps that child.
    expect(walk({
      100: { argv: RELAY_ARGV, children: [120, 150] },
      120: { argv: [], comm: 'autojump', zombie: true },
      150: { argv: SCOPE_ARGV, children: [175], comm: 'sh' },
      175: { argv: CLAUDE_ARGV, comm: 'claude' },
    }, 100)).toEqual({ pid: 175, layers: ['program-status-relay', 'session-scope'], chain: [100, 150, 175] });
  });

  it('does not take a helper that exited during the walk for the CLI', () => {
    // The listing saw the relay's `stty`; it was reaped before its name was
    // read. Its pid has no start time either, so attesting it left the session
    // without a usable process root for the rest of the CLI's life.
    expect(walk({ 100: { argv: RELAY_ARGV, children: [140] } }, 100))
      .toEqual({ pid: 100, layers: [], chain: [100] });
    expect(walk({ 100: { argv: RELAY_ARGV, children: [140, 150] }, 150: { argv: CLAUDE_ARGV, comm: 'claude' } }, 100))
      .toEqual({ pid: 150, layers: ['program-status-relay'], chain: [100, 150] });
    // macOS: exited but not reaped yet. There is no /proc to call it a zombie.
    expect(walk({ 100: { argv: RELAY_ARGV, children: [140] }, 140: { argv: [], comm: '<defunct>' } }, 100))
      .toEqual({ pid: 100, layers: [], chain: [100] });
  });

  it('unwraps a scope supervisor past a zombie child', () => {
    expect(walk({
      100: { argv: RELAY_ARGV, children: [150] },
      150: { argv: SCOPE_ARGV, children: [160, 175], comm: 'sh' },
      160: { argv: [], comm: 'sh', zombie: true },
      175: { argv: CLAUDE_ARGV, comm: 'claude' },
    }, 100)).toEqual({ pid: 175, layers: ['program-status-relay', 'session-scope'], chain: [100, 150, 175] });
  });

  it('still stops at a layer with two live children', () => {
    expect(walk({
      100: { argv: RELAY_ARGV, children: [120, 150] },
      120: { argv: ['/usr/bin/autojump'], comm: 'autojump' },
      150: { argv: SCOPE_ARGV, children: [175], comm: 'sh' },
    }, 100)).toEqual({ pid: 100, layers: [], chain: [100] });
  });

  it('unwraps a scope supervisor that is the pane itself (no relay)', () => {
    expect(walk({
      100: { argv: SCOPE_ARGV, children: [175], comm: 'sh' },
      175: { argv: CLAUDE_ARGV, comm: 'claude' },
    }, 100)).toEqual({ pid: 175, layers: ['session-scope'], chain: [100, 175] });
  });

  it('never treats the pane as a relay where none can run', () => {
    expect(walk({
      100: { argv: RELAY_ARGV, children: [150] },
      150: { argv: SCOPE_ARGV, children: [175], comm: 'sh' },
    }, 100, false).layers).toEqual([]);
  });

  it('stops at the deepest layer that is already observable', () => {
    // Relay has not forked the CLI's PTY child yet (only its stty helper).
    expect(walk({ 100: { argv: RELAY_ARGV, children: [140] }, 140: { argv: ['stty'], comm: 'stty' } }, 100))
      .toEqual({ pid: 100, layers: [], chain: [100] });
    // The relay's child is still `/usr/bin/env`, not yet exec'd into the supervisor.
    expect(walk({
      100: { argv: RELAY_ARGV, children: [150] },
      150: { argv: ['/usr/bin/env', ...SCOPE_ARGV], children: [], comm: 'env' },
    }, 100)).toEqual({ pid: 150, layers: ['program-status-relay'], chain: [100, 150] });
    // The supervisor has not forked systemd-run yet.
    expect(walk({
      100: { argv: RELAY_ARGV, children: [150] },
      150: { argv: SCOPE_ARGV, children: [], comm: 'sh' },
    }, 100)).toEqual({ pid: 150, layers: ['program-status-relay'], chain: [100, 150] });
  });

  it('leaves an unrecognised pane or an ambiguous child set alone', () => {
    expect(walk({ 100: { argv: CLAUDE_ARGV, comm: 'claude' } }, 100)).toEqual({ pid: 100, layers: [], chain: [100] });
    expect(walk({ 100: { argv: RELAY_ARGV, children: [150, 151] } }, 100).pid).toBe(100);
  });
});
