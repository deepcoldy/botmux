import { describe, it, expect } from 'vitest';
import { realpathSync } from 'node:fs';
import {
  reapOrphanTmuxServers,
  ensureServerThenReapOrphanTmuxServers,
  orphanTmuxReaperEnabled,
  reaperCandidateSocketNames,
  parseLsofSocketBindings,
  argvCarriesBotmuxSession,
  classifyReaperOwnerProbeError,
  defaultSocketPath,
  type SocketBinding,
} from '../src/core/orphan-tmux-reaper.js';
import type { ProcSnapshot } from '../src/core/worker-pool.js';

// Must honour process.env: the unit project's tmux fence (test/helpers/tmux-fence.ts)
// redirects TMUX_TMPDIR to a private root; a hard-coded {} here computes the host's
// /tmp socket, matches no fixture binding, and silently turns every reap test red
// (or green-for-the-wrong-reason outside the fence).
const SOCK = defaultSocketPath(process.env, process.getuid(), undefined);
/** Fixture path for a named (-L) socket under the same fence root. */
const namedSocket = (name: string) => defaultSocketPath(process.env, process.getuid(), name);
/** Fixture path computed by the IMPLEMENTATION for an invalid uid (-1 guard). */
const SOCK_UID_NEG1 = defaultSocketPath(process.env, -1, undefined);

const tmuxServer = (pid: number, ppid = 1, extra = ''): ProcSnapshot => ({
  pid,
  ppid,
  cmd: `tmux new-session -d -P -F #{pid} #{session_id} -s bmx-deadbeef -x 160 -y 50${extra} -- /bin/zsh`,
});

/** Default seam tail: the signal "succeeds" and the server is instantly gone,
 *  so tests never poll real pids or pay the 3 s bounded wait. */
const DEAD_ON_SIGNAL = { isAlive: () => false, sleep: () => {} } as const;

describe('reapOrphanTmuxServers (default socket)', () => {
  it('reaps a botmux tmux server displaced from the default socket', () => {
    const killed: number[] = [];
    const procs = [
      tmuxServer(100),                       // reachable, owns the socket — spared
      tmuxServer(200),                       // displaced orphan — reaped
    ];
    const bindings: SocketBinding[] = [
      { pid: 100, path: SOCK },
      { pid: 200, path: SOCK },
    ];
    const n = reapOrphanTmuxServers({
      procs,
      socketBindings: bindings,
      reachableServerPid: 100,
      kill: (pid) => killed.push(pid),
      ...DEAD_ON_SIGNAL,
    });
    expect(n).toBe(1);
    expect(killed).toEqual([200]);
  });

  it('reaps a displaced server booted by the reaper bootstrap (bmx-reap-bootstrap-<pid>)', () => {
    const killed: number[] = [];
    const procs: ProcSnapshot[] = [
      tmuxServer(100),
      // The reaper's own bootstrap booted this generation; a later real bmx
      // session attached but the server argv stays the bootstrap's forever.
      { pid: 200, ppid: 1, cmd: 'tmux new-session -d -s bmx-reap-bootstrap-4321 -x 80 -y 24' },
    ];
    const bindings: SocketBinding[] = [{ pid: 100, path: SOCK }, { pid: 200, path: SOCK }];
    const n = reapOrphanTmuxServers({
      procs,
      socketBindings: bindings,
      reachableServerPid: 100,
      kill: (p) => killed.push(p),
      ...DEAD_ON_SIGNAL,
    });
    expect(n).toBe(1);
    expect(killed).toEqual([200]);
  });

  it('never reaps when no reachable server can be identified (busy/unknown = keep)', () => {
    const killed: number[] = [];
    const procs = [tmuxServer(200)];
    const bindings: SocketBinding[] = [{ pid: 200, path: SOCK }];
    const n = reapOrphanTmuxServers({
      procs,
      socketBindings: bindings,
      reachableServerPid: null,
      kill: (p) => killed.push(p),
      ...DEAD_ON_SIGNAL,
    });
    expect(n).toBe(0);
    expect(killed).toEqual([]);
  });

  it('reaps nothing on a healthy single server (it IS the reachable owner)', () => {
    const killed: number[] = [];
    const procs = [tmuxServer(100)];
    const bindings: SocketBinding[] = [{ pid: 100, path: SOCK }];
    const n = reapOrphanTmuxServers({
      procs,
      socketBindings: bindings,
      reachableServerPid: 100,
      kill: (p) => killed.push(p),
      ...DEAD_ON_SIGNAL,
    });
    expect(n).toBe(0);
  });

  it('spares a displaced server that is NOT botmux-owned (user interactive tmux)', () => {
    const killed: number[] = [];
    const procs: ProcSnapshot[] = [
      tmuxServer(100),
      { pid: 200, ppid: 1, cmd: 'tmux new-session -d -s work -x 160 -y 50 -- /bin/zsh' },
      { pid: 201, ppid: 200, cmd: '/bin/zsh -l' },
    ];
    const bindings: SocketBinding[] = [{ pid: 100, path: SOCK }, { pid: 200, path: SOCK }];
    const n = reapOrphanTmuxServers({
      procs,
      socketBindings: bindings,
      reachableServerPid: 100,
      kill: (p) => killed.push(p),
      ...DEAD_ON_SIGNAL,
    });
    expect(n).toBe(0);
  });

  it('spares a non-tmux process even when its argv text contains new-session -s bmx-*', () => {
    // argvCarriesBotmuxSession deliberately does not require argv[0]=tmux; the
    // isTmuxBinary gate upstream is what separates a real server from, e.g., a
    // node worker whose command line merely mentions the same tokens.
    const killed: number[] = [];
    const procs: ProcSnapshot[] = [
      tmuxServer(100),
      { pid: 200, ppid: 1, cmd: 'node /opt/botmux/worker.js -- new-session -s bmx-12345678' },
    ];
    const bindings: SocketBinding[] = [{ pid: 100, path: SOCK }, { pid: 200, path: SOCK }];
    const n = reapOrphanTmuxServers({
      procs,
      socketBindings: bindings,
      reachableServerPid: 100,
      kill: (p) => killed.push(p),
      ...DEAD_ON_SIGNAL,
    });
    expect(n).toBe(0);
    expect(killed).toEqual([]);
  });

  it('ignores bindings on other socket paths', () => {
    const killed: number[] = [];
    const procs = [
      tmuxServer(100),
      { pid: 200, ppid: 1, cmd: 'tmux new-session -s bmx-11111111' },
    ];
    const bindings: SocketBinding[] = [
      { pid: 100, path: SOCK },
      { pid: 200, path: `${SOCK}.probe-tmp` },   // a -L probe socket, not default
    ];
    const n = reapOrphanTmuxServers({
      procs,
      socketBindings: bindings,
      reachableServerPid: 100,
      kill: (p) => killed.push(p),
      ...DEAD_ON_SIGNAL,
    });
    expect(n).toBe(0);
  });

  it('honours BOTMUX_DISABLE_ORPHAN_TMUX_REAP=1', () => {
    let killed = false;
    const procs = [tmuxServer(100), tmuxServer(200)];
    const bindings: SocketBinding[] = [{ pid: 100, path: SOCK }, { pid: 200, path: SOCK }];
    const n = reapOrphanTmuxServers({
      procs,
      socketBindings: bindings,
      reachableServerPid: 100,
      env: { BOTMUX_DISABLE_ORPHAN_TMUX_REAP: '1' },
      kill: () => { killed = true; },
      ...DEAD_ON_SIGNAL,
    });
    expect(n).toBe(0);
    expect(killed).toBe(false);
  });

  it('counts an ESRCH on the signal as reaped (it exited on its own)', () => {
    const procs = [tmuxServer(100), tmuxServer(200)];
    const bindings: SocketBinding[] = [{ pid: 100, path: SOCK }, { pid: 200, path: SOCK }];
    const n = reapOrphanTmuxServers({
      procs,
      socketBindings: bindings,
      reachableServerPid: 100,
      kill: () => { throw Object.assign(new Error('No such process'), { code: 'ESRCH' }); },
      ...DEAD_ON_SIGNAL,
    });
    expect(n).toBe(1);
  });

  it('does not count a server still alive after the bounded post-SIGTERM wait', () => {
    const killed: number[] = [];
    const polls: number[] = [];
    const procs = [tmuxServer(100), tmuxServer(200)];
    const bindings: SocketBinding[] = [{ pid: 100, path: SOCK }, { pid: 200, path: SOCK }];
    const n = reapOrphanTmuxServers({
      procs,
      socketBindings: bindings,
      reachableServerPid: 100,
      kill: (p) => killed.push(p),
      isAlive: () => true,   // ignores SIGHUP / stuck in teardown
      sleep: (ms) => { polls.push(ms); },
    });
    expect(n).toBe(0);
    expect(killed).toEqual([200]);
    expect(polls.length).toBeGreaterThan(0);
  });

  it('skips the pass when the reachable owner changes between the two probes (TOCTOU)', () => {
    const killed: number[] = [];
    const procs = [tmuxServer(100), tmuxServer(200)];
    const bindings: SocketBinding[] = [{ pid: 100, path: SOCK }, { pid: 200, path: SOCK }];
    const n = reapOrphanTmuxServers({
      procs,
      socketBindings: bindings,
      reachableServerPid: 100,
      reProbeReachableServerPid: () => 999,
      kill: (p) => killed.push(p),
      ...DEAD_ON_SIGNAL,
    });
    expect(n).toBe(0);
    expect(killed).toEqual([]);
  });

  it('is a no-op off linux/darwin and without getuid', () => {
    const procs = [tmuxServer(100), tmuxServer(200)];
    const bindings: SocketBinding[] = [{ pid: 100, path: SOCK }, { pid: 200, path: SOCK }];
    expect(reapOrphanTmuxServers({
      procs, socketBindings: bindings, reachableServerPid: 100,
      platform: 'win32', uid: 1, kill: () => { throw new Error('must not kill'); },
      ...DEAD_ON_SIGNAL,
    })).toBe(0);
    // The uid<0 guard: the fixture binding path MUST be computed by the
    // implementation for uid -1 itself — a SOCK-shaped fixture would already
    // mismatch at the path filter and make this case green even with the guard
    // deleted (false coverage).
    const negBindings: SocketBinding[] = [{ pid: 200, path: SOCK_UID_NEG1 }];
    const negProcs: ProcSnapshot[] = [tmuxServer(200)];
    const killed: number[] = [];
    expect(reapOrphanTmuxServers({
      procs: negProcs, socketBindings: negBindings, reachableServerPid: 100,
      platform: 'darwin', uid: -1, kill: (p) => killed.push(p),
      ...DEAD_ON_SIGNAL,
    })).toBe(0);
    expect(killed).toEqual([]);
  });
});

describe('ensureServerThenReapOrphanTmuxServers (multi-socket orchestrator)', () => {
  /**
   * Seam harness: per-socket probe state plus records of every side effect, so
   * census-first ("no boot on an empty socket") and the bootstrap flow can be
   * asserted without real tmux.
   */
  function harness(opts: {
    sockets: Array<{
      name: string | undefined;
      bindings: SocketBinding[];
      owner: { kind: 'reachable'; pid: number } | { kind: 'down' } | { kind: 'unknown' };
      /** Owner pid reported by the post-bootstrap re-probe. */
      afterBootstrapPid?: number;
      procs: ProcSnapshot[];
    }>;
  }) {
    const probes: Array<string | undefined> = [];
    const booted: string[] = [];
    const cleaned: string[] = [];
    const killed: number[] = [];
    const allBindings = opts.sockets.flatMap(s => s.bindings);
    const allProcs = [...new Map(opts.sockets.flatMap(s => s.procs.map(p => [p.pid, p]))).values()];
    const state = new Map(opts.sockets.map(s => [s.name === undefined ? '__default__' : s.name, s.owner]));
    const key = (n: string | undefined) => n === undefined ? '__default__' : n;
    const n = ensureServerThenReapOrphanTmuxServers({
      socketNames: opts.sockets.map(s => s.name),
      procs: allProcs,
      socketBindings: allBindings,
      env: process.env,
      platform: 'darwin',
      uid: process.getuid(),
      probeOwner: (name) => { probes.push(name); const o = state.get(key(name))!; return o; },
      socketFilePresent: () => true,
      startTicks: () => null,
      isBotmuxListener: () => false,
      bootstrap: (name, session) => {
        booted.push(`${name ?? 'default'}:${session}`);
        const after = opts.sockets.find(s => s.name === name)?.afterBootstrapPid;
        if (after) state.set(key(name), { kind: 'reachable', pid: after });
        return true;
      },
      cleanupBootstrap: (name, session) => { cleaned.push(`${name ?? 'default'}:${session}`); },
      kill: (pid) => { killed.push(pid); },
      ...DEAD_ON_SIGNAL,
    });
    return { n, probes, booted, cleaned, killed };
  }

  it('reaps a displaced server on the dedicated -L botmux socket (#2107)', () => {
    const PATH = namedSocket('botmux');
    const r = harness({
      sockets: [{
        name: 'botmux',
        bindings: [{ pid: 100, path: PATH }, { pid: 200, path: PATH }],
        owner: { kind: 'reachable', pid: 100 },
        procs: [tmuxServer(100), tmuxServer(200)],
      }],
    });
    expect(r.n).toBe(1);
    expect(r.killed).toEqual([200]);
    expect(r.booted).toEqual([]);           // reachable owner ⇒ no bootstrap boot
    expect(r.cleaned).toEqual([]);
  });

  it('census-first: a socket with no listener is skipped without probing OR booting', () => {
    const r = harness({
      sockets: [{
        name: undefined,
        bindings: [],                        // nothing bound — empty host socket
        owner: { kind: 'reachable', pid: 100 },  // must NOT even be consulted
        procs: [],
      }, {
        name: 'botmux',
        bindings: [],
        owner: { kind: 'down' },             // must NOT trigger a bootstrap
        procs: [],
      }],
    });
    expect(r.n).toBe(0);
    expect(r.probes).toEqual([]);
    expect(r.booted).toEqual([]);            // the whole point: never boot default to probe
    expect(r.cleaned).toEqual([]);
  });

  it('boots a bootstrap when a listener exists but the owner is down, reaps, cleans up', () => {
    const PATH = namedSocket('botmux');
    const r = harness({
      sockets: [{
        name: 'botmux',
        bindings: [{ pid: 200, path: PATH }],  // only the displaced server listens
        owner: { kind: 'down' },
        afterBootstrapPid: 300,              // bootstrap boots a fresh reachable owner
        procs: [
          tmuxServer(200),
          { pid: 300, ppid: 1, cmd: 'tmux new-session -d -s bmx-reap-bootstrap-7 -x 80 -y 24' },
        ],
      }],
    });
    expect(r.n).toBe(1);
    expect(r.killed).toEqual([200]);
    expect(r.booted.length).toBe(1);
    expect(r.booted[0]!.startsWith('botmux:bmx-reap-bootstrap-')).toBe(true);
    expect(r.cleaned).toEqual(r.booted);     // bootstrap removed
  });

  it('Linux: recovered server becomes the reachable owner — no bootstrap, no kill (own seam)', () => {
    const PATH = namedSocket('botmux');
    const booted: string[] = [];
    const recreated: number[] = [];
    const killed: number[] = [];
    let ownerState: { kind: 'down' } | { kind: 'reachable'; pid: number } = { kind: 'down' };
    const n = ensureServerThenReapOrphanTmuxServers({
      socketNames: ['botmux'],
      procs: [tmuxServer(200)],
      socketBindings: [{ pid: 200, path: PATH }],
      env: process.env,
      platform: 'linux',
      uid: process.getuid(),
      probeOwner: () => ownerState.kind === 'down' ? { kind: 'down' } : { kind: 'reachable', pid: ownerState.pid },
      listeningServerPids: () => [200],
      socketFilePresent: () => false,
      startTicks: (p) => (p === 200 ? 1000 : null),
      isBotmuxListener: (p) => p === 200,
      recreateSocket: (pid) => { recreated.push(pid); ownerState = { kind: 'reachable', pid }; },
      bootstrap: () => { booted.push('boot'); return true; },
      cleanupBootstrap: () => {},
      kill: (pid) => { killed.push(pid); },
      ...DEAD_ON_SIGNAL,
    });
    expect(recreated).toEqual([200]);
    expect(booted).toEqual([]);           // recovery worked → no bootstrap fork
    expect(killed).toEqual([]);           // pid 200 now owns its socket → nothing displaced
    expect(n).toBe(0);
  });

  it('Linux: SIGUSR1 recovery that leaves the owner down falls back to bootstrap and reaps the displaced server', () => {
    const PATH = namedSocket('botmux');
    const booted: string[] = [];
    const recreated: number[] = [];
    const n = ensureServerThenReapOrphanTmuxServers({
      socketNames: ['botmux'],
      procs: [
        tmuxServer(200),
        { pid: 300, ppid: 1, cmd: 'tmux new-session -d -s bmx-reap-bootstrap-7 -x 80 -y 24' },
      ],
      socketBindings: [{ pid: 200, path: PATH }],
      env: process.env,
      platform: 'linux',
      uid: process.getuid(),
      probeOwner: (() => {
        let calls = 0;
        return () => {
          calls += 1;
          // down, still down after USR1, then reachable as the bootstrap owner
          return calls < 3 ? { kind: 'down' as const } : { kind: 'reachable' as const, pid: 300 };
        };
      })(),
      listeningServerPids: () => [200],
      socketFilePresent: () => false,
      startTicks: (p) => (p === 200 ? 1000 : null),
      isBotmuxListener: (p) => p === 200,
      recreateSocket: (pid) => { recreated.push(pid); }, // server never comes back
      bootstrap: () => { booted.push('boot'); return true; },
      cleanupBootstrap: () => {},
      kill: () => {},
      ...DEAD_ON_SIGNAL,
    });
    expect(recreated).toEqual([200]);     // recovery attempted first
    expect(booted).toEqual(['boot']);     // then the original bootstrap fallback
    expect(n).toBe(1);                    // displaced 200 reaped against owner 300
  });

  it('darwin: SIGUSR1 recovery succeeds when socket is ENOENT and generation is attested — no bootstrap, no kill', () => {
    const PATH = namedSocket('botmux');
    const booted: string[] = [];
    const recreated: number[] = [];
    const killed: number[] = [];
    let ownerState: { kind: 'down' } | { kind: 'reachable'; pid: number } = { kind: 'down' };
    const n = ensureServerThenReapOrphanTmuxServers({
      socketNames: ['botmux'],
      procs: [tmuxServer(200)],
      socketBindings: [{ pid: 200, path: PATH }],
      env: process.env,
      platform: 'darwin',
      uid: process.getuid(),
      probeOwner: () => ownerState.kind === 'down' ? { kind: 'down' } : { kind: 'reachable', pid: ownerState.pid },
      listeningServerPids: () => [200],
      socketFilePresent: () => false,
      startTicks: p => (p === 200 ? 1796614283000123 : null),
      isBotmuxListener: (p) => p === 200,
      recreateSocket: (pid) => { recreated.push(pid); ownerState = { kind: 'reachable', pid }; },
      bootstrap: () => { booted.push('boot'); return true; },
      cleanupBootstrap: () => {},
      kill: (pid) => { killed.push(pid); },
      ...DEAD_ON_SIGNAL,
    });
    expect(recreated).toEqual([200]);
    expect(booted).toEqual([]);
    expect(killed).toEqual([]);
    expect(n).toBe(0);
  });

  it('darwin: inconclusive probe after SIGUSR1 recovery skips the socket — no bootstrap, no SIGTERM of the recovered server', () => {
    // Overlap regression: SIGUSR1 was sent to the attested newest listener R
    // (pid 200), but the 200 ms follow-up probe meets a busy server and is
    // classified unknown (ECONNREFUSED / timeout). The stale pre-recovery
    // `down` must not drive the bootstrap + reap chain, which would SIGTERM R
    // — the server the recovery was meant to preserve.
    const PATH = namedSocket('botmux');
    const booted: string[] = [];
    const recreated: number[] = [];
    const killed: Array<[number, string]> = [];
    let calls = 0;
    const n = ensureServerThenReapOrphanTmuxServers({
      socketNames: ['botmux'],
      procs: [
        tmuxServer(200),
        { pid: 300, ppid: 1, cmd: 'tmux new-session -d -s bmx-reap-bootstrap-7 -x 80 -y 24' },
      ],
      socketBindings: [{ pid: 200, path: PATH }],
      env: process.env,
      platform: 'darwin',
      uid: process.getuid(),
      probeOwner: () => {
        calls += 1;
        if (calls === 1) return { kind: 'down' as const };      // initial probe: displaced listener
        if (calls === 2) return { kind: 'unknown' as const };   // post-SIGUSR1: busy/inconclusive
        return { kind: 'reachable' as const, pid: 300 };        // would-be bootstrap owner / reap TOCTOU
      },
      listeningServerPids: () => [200],
      socketFilePresent: () => false,
      startTicks: p => (p === 200 ? 1796614283000123 : null),
      isBotmuxListener: (p) => p === 200,
      recreateSocket: (pid) => { recreated.push(pid); },
      bootstrap: () => { booted.push('boot'); return true; },
      cleanupBootstrap: () => {},
      kill: (pid, signal) => { killed.push([pid, signal]); },
      ...DEAD_ON_SIGNAL,
    });
    expect(recreated).toEqual([200]); // non-destructive recovery was attempted
    expect(calls).toBe(2);           // no post-bootstrap probe or reap TOCTOU re-probe
    expect(booted).toEqual([]);       // inconclusive outcome never bootstraps a competitor
    expect(killed).toEqual([]);       // the recovered server is never SIGTERM’d
    expect(n).toBe(0);
  });

  it('skips a socket whose owner probe is unknown (never boots, never kills)', () => {
    const PATH = namedSocket('botmux');
    const r = harness({
      sockets: [{
        name: 'botmux',
        bindings: [{ pid: 200, path: PATH }],
        owner: { kind: 'unknown' },
        procs: [tmuxServer(200)],
      }],
    });
    expect(r.n).toBe(0);
    expect(r.killed).toEqual([]);
    expect(r.booted).toEqual([]);
  });

  it('handles default and dedicated sockets independently in one pass', () => {
    const NAMED = namedSocket('botmux');
    const r = harness({
      sockets: [
        // default: healthy single server, nothing reaped
        {
          name: undefined,
          bindings: [{ pid: 100, path: SOCK }],
          owner: { kind: 'reachable', pid: 100 },
          procs: [tmuxServer(100)],
        },
        // dedicated: displaced, one reaped
        {
          name: 'botmux',
          bindings: [{ pid: 300, path: NAMED }, { pid: 400, path: NAMED }],
          owner: { kind: 'reachable', pid: 300 },
          procs: [
            { pid: 300, ppid: 1, cmd: 'tmux new-session -d -s bmx-aaaaaaaa -x 80 -y 24' },
            { pid: 400, ppid: 1, cmd: 'tmux new-session -d -s bmx-bbbbbbbb -x 80 -y 24' },
          ],
        },
      ],
    });
    expect(r.n).toBe(1);
    expect(r.killed).toEqual([400]);
  });

  it('honours the env kill-switch before any probing', () => {
    const PATH = namedSocket('botmux');
    let probed = false;
    const n = ensureServerThenReapOrphanTmuxServers({
      socketNames: ['botmux'],
      procs: [tmuxServer(200)],
      socketBindings: [{ pid: 200, path: PATH }],
      env: { BOTMUX_DISABLE_ORPHAN_TMUX_REAP: '1', ...process.env },
      platform: 'darwin',
      uid: process.getuid(),
      probeOwner: () => { probed = true; return { kind: 'reachable', pid: 100 }; },
      kill: () => { throw new Error('must not kill'); },
      ...DEAD_ON_SIGNAL,
    });
    expect(n).toBe(0);
    expect(probed).toBe(false);
  });
});

describe('orphan tmux reaper helpers', () => {
  it('orphanTmuxReaperEnabled requires BOTH the tmux backend and the default-off switch', () => {
    expect(orphanTmuxReaperEnabled('tmux', true)).toBe(true);
    expect(orphanTmuxReaperEnabled('tmux', false)).toBe(false); // default OFF — the whole point
    expect(orphanTmuxReaperEnabled('pty', true)).toBe(false);
    expect(orphanTmuxReaperEnabled('herdr', true)).toBe(false);
  });

  it('argvCarriesBotmuxSession matches botmux session names on any socket', () => {
    // The fingerprint is argv-only and socket-agnostic: -L placement must not
    // affect whether a displaced server is recognized.
    expect(argvCarriesBotmuxSession('tmux -L botmux new-session -d -s bmx-1a2b3c4d -x 160')).toBe(true);
    expect(argvCarriesBotmuxSession('tmux new-session -d -s bmx-1a2b3c4d -x 160')).toBe(true);
    expect(argvCarriesBotmuxSession('tmux new-session -s bmx-diag-1a2b3c4d')).toBe(true);
    expect(argvCarriesBotmuxSession('tmux new-session -d -s bmx-reap-bootstrap-4321')).toBe(true);
    expect(argvCarriesBotmuxSession('tmux new-session -s work')).toBe(false);
    expect(argvCarriesBotmuxSession('tmux new-session -s bmx-short')).toBe(false);
    expect(argvCarriesBotmuxSession('grep -s bmx-1a2b3c4d')).toBe(false); // no new-session
  });

  it('reaperCandidateSocketNames merges recorded, default, and preferred sockets', () => {
    // With no BOTMUX_TMUX_SOCKET override the preferred socket is 'botmux'.
    const names = reaperCandidateSocketNames([undefined, 'botmux', 'team-a', 'botmux'], {
      ...process.env,
      BOTMUX_TMUX_SOCKET: '',
    });
    expect(names).toContain(undefined);             // default (legacy records)
    expect(names).toContain('botmux');              // dedicated preferred
    expect(names).toContain('team-a');              // per-session frozen name
    expect(new Set(names).size).toBe(names.length); // deduped
  });

  it('parseLsofSocketBindings extracts pathname-bound sockets per pid', () => {
    const dump = [
      'p100', 'ctmux',
      'f6', 'tunix', 'n/private/tmp/tmux-501/default',
      'f9', 'tunix', 'n->0x1234',                                   // client end
      'p200', 'ctmux',
      'f3', 'tunix', 'n/private/tmp/tmux-501/default',
    ].join('\n');
    expect(parseLsofSocketBindings(dump)).toEqual([
      { pid: 100, path: '/private/tmp/tmux-501/default' },
      { pid: 200, path: '/private/tmp/tmux-501/default' },
    ]);
  });

  it('classifyReaperOwnerProbeError treats only no-server/ENOENT as down; ECONNREFUSED/timeout stay unknown', () => {
    expect(classifyReaperOwnerProbeError({
      status: 1, stderr: 'no server running on /private/tmp/tmux-501/botmux\n',
    })).toEqual({ kind: 'down' });
    expect(classifyReaperOwnerProbeError({
      status: 1, stderr: 'error connecting to /private/tmp/tmux-501/botmux (No such file or directory)\n',
    })).toEqual({ kind: 'down' });
    expect(classifyReaperOwnerProbeError({
      status: 1, stderr: 'error connecting to /private/tmp/tmux-501/botmux (Connection refused)\n',
    })).toEqual({ kind: 'unknown' });
    expect(classifyReaperOwnerProbeError({ code: 'ETIMEDOUT', status: null })).toEqual({ kind: 'unknown' });
    expect(classifyReaperOwnerProbeError({ killed: true, status: 1, stderr: 'no server running' })).toEqual({ kind: 'unknown' });
    // R2 P2-1: the socket PATH is interpolated into the error text. A path that
    // itself contains the phrase "no such file or directory" must not spoof a
    // authoritative down verdict when the trailing errno is ECONNREFUSED.
    expect(classifyReaperOwnerProbeError({
      status: 1,
      stderr: 'error connecting to /tmp/no such file or directory/tmux-501/botmux (Connection refused)\n',
    })).toEqual({ kind: 'unknown' });
    expect(classifyReaperOwnerProbeError({
      status: 1,
      stderr: 'error connecting to /tmp/no server running/tmux-0/botmux (Connection refused)\n',
    })).toEqual({ kind: 'unknown' });
    // The genuine trailing ENOENT errno still classifies down with an odd path.
    expect(classifyReaperOwnerProbeError({
      status: 1,
      stderr: 'error connecting to /tmp/odd dir/tmux-0/botmux (No such file or directory)\n',
    })).toEqual({ kind: 'down' });
  });

  it('R3 P2-2/P2-3: per-socket recovery failures are contained and the fingerprint is read live', () => {
    const PATH = namedSocket('botmux');

    // (a) A throwing census for the only socket is contained by the per-socket
    //     catch: the orchestrator returns instead of escaping into daemon startup.
    expect(ensureServerThenReapOrphanTmuxServers({
      socketNames: ['botmux'],
      procs: [tmuxServer(200)],
      socketBindings: [{ pid: 200, path: PATH }],
      env: process.env,
      platform: 'linux',
      uid: process.getuid(),
      probeOwner: () => ({ kind: 'down' as const }),
      listeningServerPids: () => { throw new Error('census boom'); },
      ...DEAD_ON_SIGNAL,
    })).toBe(0);

    // (b) The SIGUSR1 send fails with ESRCH inside the guard: the recovery
    //     returns false (no throw), the original bootstrap fallback runs and the
    //     stale displaced candidate is reaped against the bootstrap owner.
    const booted: string[] = [];
    const killed: number[] = [];
    let probes = 0;
    const n = ensureServerThenReapOrphanTmuxServers({
      socketNames: ['botmux'],
      procs: [
        tmuxServer(200),
        { pid: 300, ppid: 1, cmd: 'tmux new-session -d -s bmx-reap-bootstrap-7 -x 80 -y 24' },
      ],
      socketBindings: [{ pid: 200, path: PATH }],
      env: process.env,
      platform: 'linux',
      uid: process.getuid(),
      probeOwner: () => {
        probes += 1;
        return probes === 1 ? { kind: 'down' as const } : { kind: 'reachable' as const, pid: 300 };
      },
      listeningServerPids: () => [200],
      socketFilePresent: () => false,
      startTicks: () => 123,
      isBotmuxListener: (p) => p === 200,
      recreateSocket: () => { throw Object.assign(new Error('kill failed: ESRCH'), { code: 'ESRCH' }); },
      bootstrap: () => { booted.push('boot'); return true; },
      cleanupBootstrap: () => {},
      kill: (pid) => { killed.push(pid); },
      ...DEAD_ON_SIGNAL,
    });
    expect(booted).toEqual(['boot']);
    expect(killed).toEqual([200]);
    expect(n).toBe(1);

    // (c) PID-reuse shape: the startup procs snapshot still carries the old
    //     botmux argv for pid 200, but the LIVE fingerprint says the reused pid
    //     is now a non-botmux process. The recovery must withhold SIGUSR1.
    const recreated: number[] = [];
    const n2 = ensureServerThenReapOrphanTmuxServers({
      socketNames: ['botmux'],
      procs: [tmuxServer(200)],
      socketBindings: [{ pid: 200, path: PATH }],
      env: process.env,
      platform: 'linux',
      uid: process.getuid(),
      probeOwner: () => ({ kind: 'down' as const }),
      listeningServerPids: () => [200],
      socketFilePresent: () => false,
      startTicks: () => 999,
      isBotmuxListener: (p) => p !== 200,
      recreateSocket: (pid) => { recreated.push(pid); },
      bootstrap: () => true,
      cleanupBootstrap: () => {},
      kill: () => {},
      ...DEAD_ON_SIGNAL,
    });
    expect(recreated).toEqual([]);
    expect(n2).toBe(0);
  });

  it('R4 P2: Darwin with two raw listeners and one unreadable fingerprint skips the whole socket — no SIGUSR1/bootstrap/SIGTERM', () => {
    // R3 review 6238185398 scenario: 101 is the old generation (live
    // fingerprint readable), 102 the new generation whose live fingerprint
    // read fails (the production boolean reader collapses that to false).
    // The R3 code filtered before the requireUnique check, so [101] looked
    // unique: it sent SIGUSR1 to 101 and the reap path (startup procs
    // snapshot still fingerprinting both) SIGTERM'd 102. R4 must skip the
    // socket before any recovery/bootstrap/reap action.
    const PATH = namedSocket('botmux');
    const events: string[] = [];
    let probes = 0;
    const n = ensureServerThenReapOrphanTmuxServers({
      socketNames: ['botmux'],
      procs: [tmuxServer(101), tmuxServer(102)],
      socketBindings: [{ pid: 101, path: PATH }, { pid: 102, path: PATH }],
      env: process.env,
      platform: 'darwin',
      uid: process.getuid(),
      probeOwner: () => {
        probes += 1;
        // Only the initial down probe should happen; the skip must not trigger
        // a post-recovery probe or the reap TOCTOU re-probe.
        return probes === 1 ? { kind: 'down' as const } : { kind: 'reachable' as const, pid: 101 };
      },
      listeningServerPids: () => [101, 102],
      socketFilePresent: () => false,
      startTicks: (p) => (p === 101 ? 1796614283000123 : 1796614284000000),
      isBotmuxListener: (pid) => pid === 101, // 102: fingerprint read failure -> false
      recreateSocket: (pid) => { events.push(`USR1:${pid}`); },
      bootstrap: () => { events.push('bootstrap'); return true; },
      cleanupBootstrap: () => {},
      kill: (pid, signal) => { events.push(`${signal}:${pid}`); },
      ...DEAD_ON_SIGNAL,
    });
    expect(events).toEqual([]);
    expect(probes).toBe(1);
    expect(n).toBe(0);
  });

  it('defaultSocketPath honours TMUX_TMPDIR, uid, and socket name', () => {
    const varTmp = realpathSync('/var/tmp');
    expect(defaultSocketPath({}, 501, undefined)).toBe('/tmp/tmux-501/default');
    expect(defaultSocketPath({}, 501)).toBe('/tmp/tmux-501/default');
    expect(defaultSocketPath({ TMUX_TMPDIR: '/var/tmp' }, 42, 'botmux')).toBe(`${varTmp}/tmux-42/botmux`);
    expect(defaultSocketPath({ TMUX_TMPDIR: '/var/tmp' }, 42)).toBe(`${varTmp}/tmux-42/default`);
  });
});
