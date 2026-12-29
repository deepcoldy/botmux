import { describe, it, expect, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, symlinkSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  reapOrphanTmuxServers,
  ensureServerThenReapOrphanTmuxServers,
  reaperCandidateSocketNames,
  normalizeReaperSocketName,
  isValidTargetPid,
  socketPathSpellings,
  parseProcNetUnixListeningInodes,
  parseLsofSocketBindings,
  createLiveCandidateVerifier,
  defaultSocketPath,
  type SocketBinding,
  type SocketBoundaryStat,
} from '../src/core/orphan-tmux-reaper.js';
import { listProcesses, type ProcSnapshot } from '../src/core/worker-pool.js';
import { argvCarriesBotmuxSession } from '../src/core/tmux-server-guard.js';
import { isValidTmuxSocketName } from '../src/adapters/backend/tmux-socket.js';

const SOCK = defaultSocketPath(process.env, process.getuid(), undefined);
const namedSocket = (name: string) => defaultSocketPath(process.env, process.getuid(), name);
const DEAD_ON_SIGNAL = { isAlive: () => false, sleep: () => {} } as const;

const tmuxServer = (pid: number, cmd = 'tmux new-session -d -P -F #{pid} #{session_id} #{session_created} #{pane_id} #{pane_pid} -s bmx-deadbeef -x 160 -y 50 -- /bin/zsh'): ProcSnapshot => ({
  pid,
  ppid: 1,
  cmd,
});

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('orphan-tmux-reaper hardening: socket name & path boundaries', () => {
  it('normalizeReaperSocketName preserves valid labels and rejects traversal, separators, and control bytes', () => {
    expect(normalizeReaperSocketName(undefined)).toBeUndefined();
    expect(normalizeReaperSocketName('')).toBeUndefined();
    expect(normalizeReaperSocketName('   ')).toBeUndefined();
    expect(normalizeReaperSocketName('default')).toBeUndefined();
    expect(normalizeReaperSocketName('  default  ')).toBeUndefined();

    const valid = [
      'botmux',
      'team-a',
      'sock_1.2-beta',
      '-',
      '--',
      '-L',
      '-S',
      '-N',
      '-foo',
      '.hidden',
      'foo..bar',
      '...',
      'a'.repeat(64),
    ];
    for (const name of valid) {
      expect(isValidTmuxSocketName(name), `shared contract must accept ${JSON.stringify(name)}`).toBe(true);
      expect(normalizeReaperSocketName(name), `reaper must retain ${JSON.stringify(name)}`).toBe(name);
    }

    const invalid = [
      '../tmux-0/default',
      'a/b',
      'a\\b',
      'foo\0bar',
      'botmux\n',
      'botmux\r',
      '-S/tmp/other',
      '-f/tmp/x',
      '.',
      '..',
      'a'.repeat(65),
      'has space',
    ];
    for (const bad of invalid) {
      expect(normalizeReaperSocketName(bad), `expected ${JSON.stringify(bad)} to be rejected`).toBeNull();
    }
  });

  it('reaperCandidateSocketNames drops invalid names and dedupes default/undefined/blank', () => {
    const names = reaperCandidateSocketNames(
      ['default', '', '   ', undefined, '../tmux-0/default', '-f/tmp/x', 'a/b', 'team-a', 'team-a', 'botmux'],
      { ...process.env, BOTMUX_TMUX_SOCKET: '' },
    );
    expect(names).toEqual([undefined, 'team-a', 'botmux']);
  });

  it('reaperCandidateSocketNames retains recorded and preferred labels accepted by tmux-socket', () => {
    const names = reaperCandidateSocketNames(
      ['.hidden', 'foo..bar'],
      { ...process.env, BOTMUX_TMUX_SOCKET: '-foo' },
    );
    expect(names).toEqual(['.hidden', 'foo..bar', undefined, '-foo']);
  });

  it('defaultSocketPath rejects invalid socket names and preserves uid=-1 default compatibility', () => {
    expect(() => defaultSocketPath(process.env, process.getuid(), '../tmux-0/default')).toThrow();
    expect(() => defaultSocketPath(process.env, process.getuid(), '-S/tmp/x')).toThrow();
    expect(defaultSocketPath(process.env, process.getuid(), 'default')).toBe(SOCK);
    expect(defaultSocketPath(process.env, -1, undefined)).toContain('tmux--1');
  });

  it('ensureServerThenReapOrphanTmuxServers ignores invalid socketNames and deduplicates default/named passes', () => {
    const probes: Array<string | undefined> = [];
    const killed: number[] = [];
    const botmuxPath = namedSocket('botmux');
    const n = ensureServerThenReapOrphanTmuxServers({
      socketNames: ['../tmux-0/default', '-f/tmp/x', 'a/b', 'default', undefined, '  ', 'botmux', 'botmux'],
      procs: [tmuxServer(100), tmuxServer(200), tmuxServer(300), tmuxServer(400)],
      socketBindings: [
        { pid: 100, path: SOCK },
        { pid: 200, path: SOCK },
        { pid: 300, path: botmuxPath },
        { pid: 400, path: botmuxPath },
      ],
      env: process.env,
      platform: 'linux',
      uid: process.getuid(),
      probeOwner: (name) => {
        probes.push(name);
        return name === undefined
          ? { kind: 'reachable', pid: 100 }
          : { kind: 'reachable', pid: 300 };
      },
      kill: (pid) => { killed.push(pid); },
      ...DEAD_ON_SIGNAL,
    });

    expect(n).toBe(2);
    expect(killed).toEqual([200, 400]);
    // Exactly one initial probe + one TOCTOU re-probe per unique valid socket
    expect(probes).toEqual([undefined, undefined, 'botmux', 'botmux']);
  });

  it('ensureServerThenReapOrphanTmuxServers makes zero probe/kill calls when only invalid socketNames are passed', () => {
    let probed = false;
    let killed = false;
    const n = ensureServerThenReapOrphanTmuxServers({
      socketNames: ['../tmux-0/default', '-f/tmp/x', 'bad/name', '..'],
      procs: [tmuxServer(100), tmuxServer(200)],
      socketBindings: [{ pid: 100, path: SOCK }, { pid: 200, path: SOCK }],
      env: process.env,
      platform: 'linux',
      uid: process.getuid(),
      probeOwner: () => { probed = true; return { kind: 'reachable', pid: 100 }; },
      kill: () => { killed = true; },
      ...DEAD_ON_SIGNAL,
    });
    expect(n).toBe(0);
    expect(probed).toBe(false);
    expect(killed).toBe(false);
  });
});

describe('orphan-tmux-reaper hardening: symlink boundary & root-only spellings', () => {
  it('blocks symlinked tmux-<uid> directory on real filesystem (zero probe, zero kill)', () => {
    const uid = process.getuid();
    const tmpRoot = makeTempDir('reaper-symlink-dir-');
    const victimDir = join(tmpRoot, 'victim');
    mkdirSync(victimDir);
    const uidDirLink = join(tmpRoot, `tmux-${uid}`);
    symlinkSync(victimDir, uidDirLink);

    const realVictimPath = join(realpathSync(victimDir), 'botmux');
    const linkSocketPath = join(realpathSync(tmpRoot), `tmux-${uid}`, 'botmux');
    const env = { ...process.env, TMUX_TMPDIR: tmpRoot };

    // socketPathSpellings must NOT follow the tmux-<uid> symlink into victimDir
    const spellings = socketPathSpellings(linkSocketPath);
    expect(spellings.has(realVictimPath)).toBe(false);

    let probed = false;
    const killed: number[] = [];
    const n = ensureServerThenReapOrphanTmuxServers({
      socketNames: ['botmux'],
      procs: [tmuxServer(100), tmuxServer(200)],
      socketBindings: [
        { pid: 100, path: realVictimPath },
        { pid: 200, path: realVictimPath },
        { pid: 100, path: linkSocketPath },
        { pid: 200, path: linkSocketPath },
      ],
      env,
      platform: 'darwin',
      uid,
      probeOwner: () => { probed = true; return { kind: 'reachable', pid: 100 }; },
      kill: (pid) => { killed.push(pid); },
      ...DEAD_ON_SIGNAL,
    });
    expect(n).toBe(0);
    expect(probed).toBe(false);
    expect(killed).toEqual([]);

    // Single-socket entry point must also fail closed on symlinked tmux-<uid>
    let singleProbed = false;
    const singleKilled: number[] = [];
    const nSingle = reapOrphanTmuxServers({
      procs: [tmuxServer(100), tmuxServer(200)],
      socketBindings: [
        { pid: 100, path: join(realpathSync(tmpRoot), `tmux-${uid}`, 'default') },
        { pid: 200, path: join(realpathSync(tmpRoot), `tmux-${uid}`, 'default') },
      ],
      env,
      platform: 'darwin',
      uid,
      probeReachableServerPid: () => { singleProbed = true; return 100; },
      kill: (pid) => { singleKilled.push(pid); },
      ...DEAD_ON_SIGNAL,
    });
    expect(nSingle).toBe(0);
    expect(singleProbed).toBe(false);
    expect(singleKilled).toEqual([]);
  });

  it('blocks symlinked socket file inside real tmux-<uid> directory', () => {
    const uid = process.getuid();
    const tmpRoot = makeTempDir('reaper-symlink-file-');
    const victimDir = join(tmpRoot, 'victim');
    const uidDir = join(tmpRoot, `tmux-${uid}`);
    mkdirSync(victimDir);
    mkdirSync(uidDir);
    symlinkSync(join(victimDir, 'botmux'), join(uidDir, 'botmux'));

    const realSock = join(realpathSync(uidDir), 'botmux');
    let probed = false;
    const killed: number[] = [];
    const n = ensureServerThenReapOrphanTmuxServers({
      socketNames: ['botmux'],
      procs: [tmuxServer(100), tmuxServer(200)],
      socketBindings: [{ pid: 100, path: realSock }, { pid: 200, path: realSock }],
      env: { ...process.env, TMUX_TMPDIR: tmpRoot },
      platform: 'linux',
      uid,
      probeOwner: () => { probed = true; return { kind: 'reachable', pid: 100 }; },
      kill: (pid) => { killed.push(pid); },
      ...DEAD_ON_SIGNAL,
    });
    expect(n).toBe(0);
    expect(probed).toBe(false);
    expect(killed).toEqual([]);
  });

  it('blocks foreign-owned or non-directory tmux-<uid> via lstat seam', () => {
    const uid = process.getuid();
    const botmuxPath = namedSocket('botmux');
    const foreignDir: SocketBoundaryStat = {
      isSymbolicLink: () => false,
      isDirectory: () => true,
      uid: uid + 1,
    };
    let probed = false;
    const killed: number[] = [];
    const n = ensureServerThenReapOrphanTmuxServers({
      socketNames: ['botmux'],
      procs: [tmuxServer(100), tmuxServer(200)],
      socketBindings: [{ pid: 100, path: botmuxPath }, { pid: 200, path: botmuxPath }],
      env: process.env,
      platform: 'linux',
      uid,
      lstat: () => foreignDir,
      probeOwner: () => { probed = true; return { kind: 'reachable', pid: 100 }; },
      kill: (pid) => { killed.push(pid); },
      ...DEAD_ON_SIGNAL,
    });
    expect(n).toBe(0);
    expect(probed).toBe(false);
    expect(killed).toEqual([]);
  });

  it('preserves realpath of socketRoot when tmux-<uid> is ENOENT (macOS /tmp -> /private/tmp)', () => {
    const uid = 999_501;
    const enoent = () => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    };

    // Real-fs check with symlinked root and absent tmux-<uid>
    const base = makeTempDir('reaper-enoent-root-');
    const realRoot = join(base, 'real-root');
    const linkRoot = join(base, 'link-root');
    mkdirSync(realRoot);
    symlinkSync(realRoot, linkRoot);
    const spellings = socketPathSpellings(join(linkRoot, `tmux-${uid}`, 'botmux'));
    expect(spellings.has(join(realpathSync(realRoot), `tmux-${uid}`, 'botmux'))).toBe(true);

    // End-to-end macOS simulation: /tmp/tmux-<uid> is ENOENT, binding is under /private/tmp/tmux-<uid>/botmux
    const killed: number[] = [];
    const n = ensureServerThenReapOrphanTmuxServers({
      socketNames: ['botmux'],
      procs: [tmuxServer(100), tmuxServer(200)],
      socketBindings: [
        { pid: 100, path: `/private/tmp/tmux-${uid}/botmux` },
        { pid: 200, path: `/private/tmp/tmux-${uid}/botmux` },
      ],
      env: {},
      platform: 'darwin',
      uid,
      lstat: enoent,
      realpath: (p) => {
        if (p === '/tmp') return '/private/tmp';
        return enoent();
      },
      probeOwner: () => ({ kind: 'reachable', pid: 100 }),
      kill: (pid) => { killed.push(pid); },
      ...DEAD_ON_SIGNAL,
    });
    expect(n).toBe(1);
    expect(killed).toEqual([200]);
  });
});

describe('orphan-tmux-reaper hardening: PID validation, multi-candidate TOCTOU & pre-kill verification', () => {
  it('isValidTargetPid rejects <= 1, non-integers, and process.pid', () => {
    expect(isValidTargetPid(0)).toBe(false);
    expect(isValidTargetPid(-1)).toBe(false);
    expect(isValidTargetPid(-42)).toBe(false);
    expect(isValidTargetPid(1)).toBe(false);
    expect(isValidTargetPid(Number.NaN)).toBe(false);
    expect(isValidTargetPid(Number.POSITIVE_INFINITY)).toBe(false);
    expect(isValidTargetPid(2.5)).toBe(false);
    expect(isValidTargetPid(process.pid)).toBe(false);
    expect(isValidTargetPid(process.pid + 1000)).toBe(true);
  });

  it('parseLsofSocketBindings drops malformed/invalid PIDs and resets active pid to null', () => {
    const validPid = process.pid + 500;
    const dump = [
      `p${validPid}`,
      'f3',
      'n/private/tmp/tmux-501/default',
      'p', // empty pid line -> must reset pid to null, NOT become 0 or reuse validPid
      'f4',
      'n/private/tmp/tmux-501/default',
      'p-1',
      'f5',
      'n/private/tmp/tmux-501/default',
      'p0',
      'f6',
      'n/private/tmp/tmux-501/default',
      'p1',
      'f7',
      'n/private/tmp/tmux-501/default',
      `p${process.pid}`,
      'f8',
      'n/private/tmp/tmux-501/default',
      'pabc',
      'f9',
      'n/private/tmp/tmux-501/default',
    ].join('\n');
    expect(parseLsofSocketBindings(dump)).toEqual([
      { pid: validPid, path: '/private/tmp/tmux-501/default' },
    ]);
  });

  it('never sends SIGTERM to pid 0, -1, 1, NaN, or process.pid even if injected in bindings', () => {
    const killed: number[] = [];
    const badPids = [0, -1, 1, Number.NaN, process.pid];
    const procs: ProcSnapshot[] = [
      tmuxServer(100),
      ...badPids.map(pid => tmuxServer(pid)),
    ];
    const bindings: SocketBinding[] = [
      { pid: 100, path: SOCK },
      ...badPids.map(pid => ({ pid, path: SOCK })),
    ];
    const n = reapOrphanTmuxServers({
      procs,
      socketBindings: bindings,
      reachableServerPid: 100,
      kill: (pid) => { killed.push(pid); },
      ...DEAD_ON_SIGNAL,
    });
    expect(n).toBe(0);
    expect(killed).toEqual([]);
  });

  it('re-probes owner before 2nd candidate and aborts when owner switches to that candidate', () => {
    const killed: number[] = [];
    let ownerPid = 100;
    let reProbeCount = 0;
    const n = reapOrphanTmuxServers({
      procs: [tmuxServer(100), tmuxServer(200), tmuxServer(201)],
      socketBindings: [
        { pid: 100, path: SOCK },
        { pid: 200, path: SOCK },
        { pid: 201, path: SOCK },
      ],
      reachableServerPid: 100,
      reProbeReachableServerPid: () => {
        reProbeCount += 1;
        return ownerPid;
      },
      kill: (pid) => {
        killed.push(pid);
        // After candidate 200 is signalled, 201 takes over as live owner
        if (pid === 200) ownerPid = 201;
      },
      ...DEAD_ON_SIGNAL,
    });
    expect(n).toBe(1);
    expect(killed).toEqual([200]);
    expect(reProbeCount).toBe(2);
  });

  it('withholds SIGTERM when verifyCandidateBeforeKill returns false or throws (PID reuse protection)', () => {
    const killed: number[] = [];
    const n = reapOrphanTmuxServers({
      procs: [tmuxServer(100), tmuxServer(200), tmuxServer(201)],
      socketBindings: [
        { pid: 100, path: SOCK },
        { pid: 200, path: SOCK },
        { pid: 201, path: SOCK },
      ],
      reachableServerPid: 100,
      verifyCandidateBeforeKill: (pid) => {
        if (pid === 200) return false;
        throw new Error('verification boom');
      },
      kill: (pid) => { killed.push(pid); },
      ...DEAD_ON_SIGNAL,
    });
    expect(n).toBe(0);
    expect(killed).toEqual([]);
  });

  it('re-probes the reachable owner after live identity verification and before SIGTERM', () => {
    let ownerPid = 100;
    const killed: number[] = [];
    const n = reapOrphanTmuxServers({
      procs: [tmuxServer(100), tmuxServer(200)],
      socketBindings: [{ pid: 200, path: SOCK }],
      reachableServerPid: 100,
      reProbeReachableServerPid: () => ownerPid,
      verifyCandidateBeforeKill: () => {
        // Simulate the candidate binding the socket while a slow live argv or
        // start-identity probe is in flight. Its own identity stays valid, but
        // it is now the reachable owner and must not be reaped.
        ownerPid = 200;
        return true;
      },
      kill: (pid) => { killed.push(pid); },
      ...DEAD_ON_SIGNAL,
    });
    expect(n).toBe(0);
    expect(killed).toEqual([]);
  });

  it('withholds SIGTERM when the fresh listener census loses the candidate or fails', () => {
    const censuses: Array<() => number[] | null> = [
      () => [],
      () => null,
      () => { throw new Error('census changed mid-read'); },
    ];
    for (const listeningServerPids of censuses) {
      const killed: number[] = [];
      const n = reapOrphanTmuxServers({
        procs: [tmuxServer(100), tmuxServer(200)],
        socketBindings: [{ pid: 200, path: SOCK }],
        listeningServerPids,
        reachableServerPid: 100,
        kill: (pid) => { killed.push(pid); },
        ...DEAD_ON_SIGNAL,
      });
      expect(n).toBe(0);
      expect(killed).toEqual([]);
    }
  });

  it('keeps reaping when the fresh listener census confirms the displaced candidate', () => {
    const killed: number[] = [];
    const n = reapOrphanTmuxServers({
      procs: [tmuxServer(100), tmuxServer(200)],
      socketBindings: [{ pid: 200, path: SOCK }],
      listeningServerPids: () => [200],
      reachableServerPid: 100,
      kill: (pid) => { killed.push(pid); },
      ...DEAD_ON_SIGNAL,
    });
    expect(n).toBe(1);
    expect(killed).toEqual([200]);
  });

  it('createLiveCandidateVerifier rejects reused PIDs whose startTicks or live argv changed', () => {
    const pid = process.pid + 700;
    const snapshot = new Map<number, number | null>([[pid, 12345]]);
    let liveTicks: number | null = 12345;
    let liveBotmux = true;
    const verify = createLiveCandidateVerifier(
      snapshot,
      (p) => p === pid && liveBotmux,
      (p) => (p === pid ? liveTicks : null),
    );

    expect(verify(pid)).toBe(true);

    // PID reused by a newer process (different startTicks)
    liveTicks = 99999;
    expect(verify(pid)).toBe(false);

    // startTicks unreadable -> fail closed
    liveTicks = null;
    expect(verify(pid)).toBe(false);

    // Live argv no longer botmux
    liveTicks = 12345;
    liveBotmux = false;
    expect(verify(pid)).toBe(false);

    // Missing from snapshot or invalid PID
    liveBotmux = true;
    expect(verify(pid + 1)).toBe(false);
    expect(verify(process.pid)).toBe(false);
    expect(verify(0)).toBe(false);
  });
});

describe('orphan-tmux-reaper hardening: argv spoofing, ReDoS & leading whitespace', () => {
  it('rejects -s bmx-* appearing after --, inside flag values, or in positional commands', () => {
    const spoofed = [
      'tmux new-session -s work -- grep -s bmx-deadbeef /tmp/a',
      'tmux new-session -s work -n "test -s bmx-12345678"',
      "tmux new-session -s work -n 'test -s bmx-12345678'",
      'tmux new-session -n "test -s bmx-12345678"',
      'tmux new-session -n -s bmx-12345678',
      'tmux new-session grep -s bmx-deadbeef /tmp/a',
      'tmux new-session -s work grep -s bmx-deadbeef /tmp/a',
      'tmux new-session -- grep -s bmx-deadbeef',
      'tmux send-keys -t work new-session -s bmx-deadbeef',
      'tmux -f new-session attach -s bmx-deadbeef',
      'tmux new-session -s work -s bmx-deadbeef',
      'tmux new-session -s work ; new-session -s bmx-deadbeef',
    ];
    for (const cmd of spoofed) {
      expect(argvCarriesBotmuxSession(cmd), `must reject spoofed cmd: ${cmd}`).toBe(false);
    }
  });

  it('accepts genuine botmux new-session invocations including multi-field -F format and global flags', () => {
    const genuine = [
      'tmux new-session -d -P -F #{pid} #{session_id} #{session_created} #{pane_id} #{pane_pid} -s bmx-deadbeef -x 160 -y 50 -- /usr/bin/env bash',
      'tmux -L botmux -N new-session -d -s bmx-1a2b3c4d -x 160 -y 50',
      '  /opt/homebrew/bin/tmux -L botmux new-session -d -s bmx-diag-1a2b3c4d -x 160 -y 50',
      'tmux new-session -d -s bmx-reap-bootstrap-4321 -x 80 -y 24',
      'tmux new-session -d -s bmx-deadbeef -x 160 -y 50 ; set-option -t bmx-deadbeef remain-on-exit on',
    ];
    for (const cmd of genuine) {
      expect(argvCarriesBotmuxSession(cmd), `must accept genuine cmd: ${cmd}`).toBe(true);
    }
  });

  it('handles pathological repeated new-session cmdline in linear time (no ReDoS)', () => {
    const huge = `tmux ${'new-session '.repeat(10_000)}-s work`;
    const t0 = performance.now();
    expect(argvCarriesBotmuxSession(huge)).toBe(false);
    expect(performance.now() - t0).toBeLessThan(500);
  });

  it('reapOrphanTmuxServers recognizes leading-whitespace tmux cmd and spares spoofed user tmux', () => {
    const killed: number[] = [];
    const n = reapOrphanTmuxServers({
      procs: [
        tmuxServer(100),
        tmuxServer(200, '   /usr/bin/tmux new-session -d -s bmx-deadbeef -x 160 -y 50'),
        tmuxServer(201, 'tmux new-session -s work -- grep -s bmx-deadbeef /tmp/a'),
      ],
      socketBindings: [
        { pid: 100, path: SOCK },
        { pid: 200, path: SOCK },
        { pid: 201, path: SOCK },
      ],
      reachableServerPid: 100,
      kill: (pid) => { killed.push(pid); },
      ...DEAD_ON_SIGNAL,
    });
    expect(n).toBe(1);
    expect(killed).toEqual([200]);
  });

  it('accepts the historical three-field -F launch when exact argv boundaries are available', () => {
    const oldArgv = [
      'tmux', 'new-session', '-d', '-P', '-F', '#{pid} #{session_id} #{session_created}',
      '-s', 'bmx-deadbeef', '-x', '160', '-y', '50', '--', '/bin/zsh',
    ];
    const oldProc: ProcSnapshot = {
      pid: 200,
      ppid: 1,
      cmd: oldArgv.join(' '),
      argv: oldArgv,
    };

    const killed: number[] = [];
    const n = reapOrphanTmuxServers({
      procs: [tmuxServer(100), oldProc],
      socketBindings: [{ pid: 100, path: SOCK }, { pid: 200, path: SOCK }],
      listeningServerPids: () => [200],
      reachableServerPid: 100,
      kill: (pid) => { killed.push(pid); },
      ...DEAD_ON_SIGNAL,
    });

    expect(n).toBe(1);
    expect(killed).toEqual([200]);
  });

  it.skipIf(process.platform !== 'linux')(
    'reaps a historical three-field server through the real /proc argv and live verifier',
    async () => {
      const oldArgs = [
        'new-session', '-d', '-P', '-F', '#{pid} #{session_id} #{session_created}',
        '-s', 'bmx-deadbeef', '-x', '160', '-y', '50', '--', '/bin/zsh',
      ];
      const child = spawn(
        'bash',
        ['-c', `exec -a tmux bash -c read ${oldArgs.map(arg => JSON.stringify(arg)).join(' ')}`],
        { stdio: ['pipe', 'ignore', 'ignore'] },
      );
      const pid = child.pid!;
      try {
        const deadline = Date.now() + 2000;
        while (Date.now() < deadline) {
          const proc = listProcesses().find(p => p.pid === pid);
          if (proc?.argv?.includes('new-session')) break;
          await new Promise(resolve => setTimeout(resolve, 20));
        }

        const killed: number[] = [];
        const n = reapOrphanTmuxServers({
          socketBindings: [{ pid, path: SOCK }],
          reachableServerPid: 100,
          listeningServerPids: () => [pid],
          kill: (candidatePid) => { killed.push(candidatePid); },
          ...DEAD_ON_SIGNAL,
        });

        expect(n).toBe(1);
        expect(killed).toEqual([pid]);
      } finally {
        child.kill('SIGKILL');
      }
    },
  );
});

describe('orphan-tmux-reaper hardening: fail-closed recovery & PID dedup', () => {
  it('fails closed (zero recreate, zero bootstrap, zero kill) when listeningServerPids returns null', () => {
    const botmuxPath = namedSocket('botmux');
    for (const platform of ['linux', 'darwin'] as const) {
      const events: string[] = [];
      const n = ensureServerThenReapOrphanTmuxServers({
        socketNames: ['botmux'],
        procs: [tmuxServer(200)],
        socketBindings: [{ pid: 200, path: botmuxPath }],
        env: process.env,
        platform,
        uid: process.getuid(),
        probeOwner: () => ({ kind: 'down' }),
        listeningServerPids: () => null,
        recreateSocket: (pid) => { events.push(`usr1:${pid}`); },
        bootstrap: () => { events.push('bootstrap'); return true; },
        kill: (pid) => { events.push(`kill:${pid}`); },
        ...DEAD_ON_SIGNAL,
      });
      expect(n).toBe(0);
      expect(events).toEqual([]);
    }
  });

  it('Linux: fails closed when >=2 botmux listeners have tied or missing startTicks', () => {
    const botmuxPath = namedSocket('botmux');
    for (const ticks of [
      () => 1000, // tied
      (p: number) => (p === 101 ? 1000 : null), // missing
    ]) {
      const events: string[] = [];
      const n = ensureServerThenReapOrphanTmuxServers({
        socketNames: ['botmux'],
        procs: [tmuxServer(101), tmuxServer(102)],
        socketBindings: [
          { pid: 101, path: botmuxPath },
          { pid: 102, path: botmuxPath },
        ],
        env: process.env,
        platform: 'linux',
        uid: process.getuid(),
        probeOwner: () => ({ kind: 'down' }),
        listeningServerPids: () => [101, 102],
        socketFilePresent: () => false,
        startTicks: ticks,
        isBotmuxListener: (p) => p === 101 || p === 102,
        recreateSocket: (pid) => { events.push(`usr1:${pid}`); },
        bootstrap: () => { events.push('bootstrap'); return true; },
        kill: (pid) => { events.push(`kill:${pid}`); },
        ...DEAD_ON_SIGNAL,
      });
      expect(n).toBe(0);
      expect(events).toEqual([]);
    }
  });

  it('Darwin: deduplicates repeated PIDs from multi-fd listener census and recovers via SIGUSR1', () => {
    const botmuxPath = namedSocket('botmux');
    const recreated: number[] = [];
    const booted: string[] = [];
    const killed: number[] = [];
    let ownerState: { kind: 'down' } | { kind: 'reachable'; pid: number } = { kind: 'down' };

    const n = ensureServerThenReapOrphanTmuxServers({
      socketNames: ['botmux'],
      procs: [tmuxServer(200)],
      socketBindings: [
        { pid: 200, path: botmuxPath },
        { pid: 200, path: botmuxPath },
      ],
      env: process.env,
      platform: 'darwin',
      uid: process.getuid(),
      probeOwner: () => ownerState,
      listeningServerPids: () => [200, 200],
      socketFilePresent: () => false,
      startTicks: (p) => (p === 200 ? 1796614283000123 : null),
      isBotmuxListener: (p) => p === 200,
      recreateSocket: (pid) => {
        recreated.push(pid);
        ownerState = { kind: 'reachable', pid };
      },
      bootstrap: () => { booted.push('boot'); return true; },
      kill: (pid) => { killed.push(pid); },
      ...DEAD_ON_SIGNAL,
    });
    expect(recreated).toEqual([200]);
    expect(booted).toEqual([]);
    expect(killed).toEqual([]);
    expect(n).toBe(0);
  });
});

describe('orphan-tmux-reaper hardening: /proc/net/unix, clock/budget & exception containment', () => {
  it('parseProcNetUnixListeningInodes filters listening SOCK_STREAM only and preserves spaces in paths', () => {
    const content = [
      'Num       RefCount Protocol Flags    Type St Inode Path',
      '0000000000000000: 00000002 00000000 00010000 0001 01 1001 /tmp/tmux-501/default',
      '0000000000000000: 00000002 00000000 00010000 0001 01 1002 /tmp/my  spaced dir/tmux-501/botmux\r',
      '0000000000000000: 00000003 00000000 00000000 0001 03 1003 /tmp/tmux-501/default', // connected client
      '0000000000000000: 00000002 00000000 00000000 0001 01 1004 /tmp/tmux-501/default', // bound non-listening
      '0000000000000000: 00000002 00000000 00010000 0002 01 1005 /tmp/dgram.sock',        // SOCK_DGRAM
      '0000000000000000: 00000002 00000000 00010000 0001 01 1006 @abstract-socket',       // abstract namespace
      '0000000000000000: 00000002 00000000 00010000 0001 01 1007',                        // no path
    ].join('\n');
    const map = parseProcNetUnixListeningInodes(content);
    expect([...map.entries()]).toEqual([
      ['1001', '/tmp/tmux-501/default'],
      ['1002', '/tmp/my  spaced dir/tmux-501/botmux'],
    ]);
  });

  it('bounds wait under clock rollback and caps total wait budget across 5 stuck orphans', () => {
    // (a) Clock rollback: nowMs walks backward every call
    let clock = 5000;
    const rollbackSleeps: number[] = [];
    const nRollback = reapOrphanTmuxServers({
      procs: [tmuxServer(100), tmuxServer(200)],
      socketBindings: [{ pid: 100, path: SOCK }, { pid: 200, path: SOCK }],
      reachableServerPid: 100,
      kill: () => {},
      isAlive: () => true,
      sleep: (ms) => { rollbackSleeps.push(ms); },
      nowMs: () => { clock -= 500; return clock; },
    });
    expect(nRollback).toBe(0);
    expect(rollbackSleeps.length).toBeGreaterThan(0);
    expect(rollbackSleeps.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(3000);

    // (b) Slow real clock: +1500ms per sleep finishes in 2 polls
    let fastForward = 0;
    const fastSleeps: number[] = [];
    reapOrphanTmuxServers({
      procs: [tmuxServer(100), tmuxServer(200)],
      socketBindings: [{ pid: 100, path: SOCK }, { pid: 200, path: SOCK }],
      reachableServerPid: 100,
      kill: () => {},
      isAlive: () => true,
      sleep: (ms) => { fastSleeps.push(ms); fastForward += 1500; },
      nowMs: () => fastForward,
    });
    expect(fastSleeps.length).toBe(2);

    // (c) 5 stuck orphans: total wait budget capped at 10_000ms (not 5 * 3_000 = 15_000ms)
    const stuckPids = [201, 202, 203, 204, 205];
    const totalSleeps: number[] = [];
    const killed: number[] = [];
    const nMany = reapOrphanTmuxServers({
      procs: [tmuxServer(100), ...stuckPids.map(p => tmuxServer(p))],
      socketBindings: [{ pid: 100, path: SOCK }, ...stuckPids.map(pid => ({ pid, path: SOCK }))],
      reachableServerPid: 100,
      kill: (pid) => { killed.push(pid); },
      isAlive: () => true,
      sleep: (ms) => { totalSleeps.push(ms); },
      nowMs: () => 0,
    });
    expect(nMany).toBe(0);
    expect(killed).toEqual(stuckPids);
    const totalSleptMs = totalSleeps.reduce((a, b) => a + b, 0);
    expect(totalSleptMs).toBeLessThanOrEqual(10_000);
    expect(totalSleptMs).toBeGreaterThan(9_000);
  });

  it('contains throws from isAlive, sleep, probeReachableServerPid, and avoids double cleanupBootstrap', () => {
    // (a) isAlive throws -> fail-closed (not counted as reaped, no uncaught error)
    expect(reapOrphanTmuxServers({
      procs: [tmuxServer(100), tmuxServer(200)],
      socketBindings: [{ pid: 100, path: SOCK }, { pid: 200, path: SOCK }],
      reachableServerPid: 100,
      kill: () => {},
      isAlive: () => { throw new Error('isAlive boom'); },
      sleep: () => {},
    })).toBe(0);

    // (b) sleep throws -> contained
    expect(reapOrphanTmuxServers({
      procs: [tmuxServer(100), tmuxServer(200)],
      socketBindings: [{ pid: 100, path: SOCK }, { pid: 200, path: SOCK }],
      reachableServerPid: 100,
      kill: () => {},
      isAlive: () => true,
      sleep: () => { throw new Error('sleep boom'); },
    })).toBe(0);

    // (c) probeReachableServerPid throws -> returns 0 cleanly
    expect(reapOrphanTmuxServers({
      procs: [tmuxServer(100), tmuxServer(200)],
      socketBindings: [{ pid: 100, path: SOCK }, { pid: 200, path: SOCK }],
      probeReachableServerPid: () => { throw new Error('probe boom'); },
      kill: () => {},
      ...DEAD_ON_SIGNAL,
    })).toBe(0);

    // (d) cleanupBootstrap throws inside finally -> called ONCE, not twice via outer catch
    const botmuxPath = namedSocket('botmux');
    let cleanupCalls = 0;
    let probeCalls = 0;
    const n = ensureServerThenReapOrphanTmuxServers({
      socketNames: ['botmux'],
      procs: [
        tmuxServer(200),
        tmuxServer(300, 'tmux new-session -d -s bmx-reap-bootstrap-7 -x 80 -y 24'),
      ],
      socketBindings: [{ pid: 200, path: botmuxPath }],
      env: process.env,
      platform: 'linux',
      uid: process.getuid(),
      probeOwner: () => {
        probeCalls += 1;
        return probeCalls === 1 ? { kind: 'down' } : { kind: 'reachable', pid: 300 };
      },
      listeningServerPids: () => [200],
      socketFilePresent: () => true,
      isBotmuxListener: () => false,
      startTicks: () => null,
      bootstrap: () => true,
      cleanupBootstrap: () => {
        cleanupCalls += 1;
        throw new Error('cleanup boom');
      },
      kill: () => {},
      ...DEAD_ON_SIGNAL,
    });
    expect(n).toBe(1);
    expect(cleanupCalls).toBe(1);

    // (e) cleanupBootstrap throws when post-bootstrap re-probe fails -> also called ONCE
    let failedCleanupCalls = 0;
    const n2 = ensureServerThenReapOrphanTmuxServers({
      socketNames: ['botmux'],
      procs: [tmuxServer(200)],
      socketBindings: [{ pid: 200, path: botmuxPath }],
      env: process.env,
      platform: 'linux',
      uid: process.getuid(),
      probeOwner: () => ({ kind: 'down' }),
      listeningServerPids: () => [200],
      socketFilePresent: () => true,
      isBotmuxListener: () => false,
      startTicks: () => null,
      bootstrap: () => true,
      cleanupBootstrap: () => {
        failedCleanupCalls += 1;
        throw new Error('cleanup boom 2');
      },
      kill: () => {},
      ...DEAD_ON_SIGNAL,
    });
    expect(n2).toBe(0);
    expect(failedCleanupCalls).toBe(1);

    // (f) post-bootstrap probeOwner throws -> outer catch cleans up bootstrap ONCE without crashing
    let catchCleanupCalls = 0;
    let probeStep = 0;
    const n3 = ensureServerThenReapOrphanTmuxServers({
      socketNames: ['botmux'],
      procs: [tmuxServer(200)],
      socketBindings: [{ pid: 200, path: botmuxPath }],
      env: process.env,
      platform: 'linux',
      uid: process.getuid(),
      probeOwner: () => {
        probeStep += 1;
        if (probeStep === 1) return { kind: 'down' };
        throw new Error('post-bootstrap probe boom');
      },
      listeningServerPids: () => [200],
      socketFilePresent: () => true,
      isBotmuxListener: () => false,
      startTicks: () => null,
      bootstrap: () => true,
      cleanupBootstrap: () => {
        catchCleanupCalls += 1;
        throw new Error('cleanup boom 3');
      },
      kill: () => {},
      ...DEAD_ON_SIGNAL,
    });
    expect(n3).toBe(0);
    expect(catchCleanupCalls).toBe(1);
  });
});
