import { describe, it, expect, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  decideBootDirective,
  linuxListeningServerPids,
  parseDarwinStartIdentityMicros,
  parseProcNetUnix,
  parseLsofListeners,
  parseLsofListenerResult,
  recoverNewestBotmuxSocket,
  resolveBootDirective,
  tmuxSocketPath,
  tmuxSocketPathSpellings,
  newestBotmuxListener,
  type LinuxCensusFs,
  type TmuxOwnerProbe,
} from '../src/core/tmux-server-guard.js';

// /proc/net/unix captured on Linux tmux 3.0a: a LISTENING server row
// (Flags 00010000, St 01), a connected client row with the SAME pathname
// (Flags 0, St 03), and a bound-but-never-listening row (Flags 0, St 01).
const PROC_TABLE = [
  'Num       RefCount Protocol Flags    Type St Inode Path',
  '0000000000000000: 00000002 00000000 00010000 0001 01 190164873 /tmp/u/tmux-1001/botmux',
  '0000000000000000: 00000003 00000000 00000000 0001 03 190178051 /tmp/u/tmux-1001/botmux',
  '0000000000000000: 00000002 00000000 00000000 0001 01 190749868 /tmp/u/tmux-1001/stalebound',
  '0000000000000000: 00000002 00000000 00010000 0001 01 190200000 /tmp/u/tmux-1001/otherlabel',
].join('\n');

describe('parseProcNetUnix', () => {
  const rows = parseProcNetUnix(PROC_TABLE);
  it('counts only listening-flag + state-01 STREAM rows as listening', () => {
    expect(rows.find(r => r.inode === '190164873')?.listening).toBe(true);
    expect(rows.find(r => r.inode === '190178051')?.listening).toBe(false);
    expect(rows.find(r => r.inode === '190749868')?.listening).toBe(false);
  });
});

const base = {
  owner: { kind: 'connect-error' } as TmuxOwnerProbe,
  listeners: [] as number[] | null,
  filePresent: false as boolean | null,
  supportsNoFork: false,
  canSignalRecovery: true,
  isBotmuxListener: () => false,
  startTicks: () => null,
};

describe('decideBootDirective', () => {
  it('reachable owner → spawn attach; -N only when supported', () => {
    expect(decideBootDirective({ ...base, owner: { kind: 'reachable', pid: 7 }, supportsNoFork: true }))
      .toEqual({ mode: 'spawn', noFork: true });
    expect(decideBootDirective({ ...base, owner: { kind: 'reachable', pid: 7 }, supportsNoFork: false }))
      .toEqual({ mode: 'spawn', noFork: false });
  });

  it('Linux: zero listeners cold-boots for every non-reachable owner answer', () => {
    for (const owner of ['connect-error', 'no-server', 'unknown'] as const) {
      expect(decideBootDirective({ ...base, owner: { kind: owner } as TmuxOwnerProbe }))
        .toEqual({ mode: 'spawn', noFork: false });
    }
  });

  it('FAILS CLOSED: an unreadable census (null) never collapses to a cold boot', () => {
    for (const owner of ['connect-error', 'no-server', 'unknown'] as const) {
      expect(decideBootDirective({ ...base, owner: { kind: owner } as TmuxOwnerProbe, listeners: null }).mode)
        .toBe('wait');
    }
  });

  it('macOS: a RESIDUAL dead socket file (no-server + census read, 0 listeners) cold-boots', () => {
    // tmux leaves the socket file behind after kill-server/SIGKILL/last-session
    // exit. lsof succeeds and finds NO bound process → positive cold evidence
    // (a backlogged live server is still bound and a full lsof scan sees it).
    const d = decideBootDirective({
      ...base, owner: { kind: 'no-server' }, listeners: [],
      filePresent: true, supportsNoFork: true, canSignalRecovery: false,
    });
    expect(d).toEqual({ mode: 'spawn', noFork: false });
  });

  it('macOS: connect-error + census read, 0 listeners also cold-boots', () => {
    const d = decideBootDirective({
      ...base, owner: { kind: 'connect-error' }, listeners: [],
      filePresent: true, supportsNoFork: true, canSignalRecovery: false,
    });
    expect(d).toEqual({ mode: 'spawn', noFork: false });
  });

  it('macOS: census UNREADABLE (null) still fails closed even with no-server', () => {
    const d = decideBootDirective({
      ...base, owner: { kind: 'no-server' }, listeners: null,
      filePresent: true, supportsNoFork: true, canSignalRecovery: false,
    });
    expect(d.mode).toBe('wait');
  });

  it('macOS: a live silent listener the census sees still waits, never boots', () => {
    const d = decideBootDirective({
      ...base, owner: { kind: 'connect-error' }, listeners: [64032],
      filePresent: true, supportsNoFork: true, canSignalRecovery: false,
    });
    expect(d).toMatchObject({ mode: 'wait', unprotected: false });
  });

  it('ENOENT socket + one botmux listener on Linux → SIGUSR1 recreate', () => {
    expect(decideBootDirective({ ...base, listeners: [4101], isBotmuxListener: p => p === 4101 }))
      .toEqual({ mode: 'recreate-socket', pid: 4101 });
  });

  it('socket file PRESENT + a botmux listener → wait; USR1 may only fire on a provably ENOENT path', () => {
    // SIGUSR1 first unlinks then binds the path: signalling while a socket file
    // exists could delete a freshly booted SUCCESSOR's socket. The ENOENT
    // precondition is what prevents that, so a fingerprinted listener alone
    // must never be enough.
    const d = decideBootDirective({
      ...base, listeners: [4101], filePresent: true, isBotmuxListener: p => p === 4101,
    });
    expect(d.mode).toBe('wait');
  });

  it('multi-orphan shape: ENOENT + THREE bmx listeners → recreate the NEWEST', () => {
    const ticks = new Map([[4101, 100], [4202, 200], [4303, 300]]);
    expect(decideBootDirective({
      ...base, listeners: [4101, 4202, 4303],
      isBotmuxListener: p => ticks.has(p), startTicks: p => ticks.get(p) ?? null,
    })).toEqual({ mode: 'recreate-socket', pid: 4303 });
  });

  it('newestBotmuxListener: single listener succeeds; multi-listener with unknown/tied ticks fails closed; no bmx → null', () => {
    expect(newestBotmuxListener([1], () => true, () => null)).toBe(1);
    expect(newestBotmuxListener([1, 2], () => true, () => null)).toBeNull();
    expect(newestBotmuxListener([1, 2], () => true, p => (p === 1 ? 100 : null))).toBeNull();
    expect(newestBotmuxListener([1, 2], () => true, () => 200)).toBeNull();
    expect(newestBotmuxListener([1, 2, 3], () => true, p => (p === 1 ? 100 : 200))).toBeNull();
    expect(newestBotmuxListener([1, 2, 3], () => true, p => p * 100)).toBe(3);
    expect(newestBotmuxListener([9], () => false, () => 5)).toBeNull();
  });

  it('newestBotmuxListener requireUnique: Darwin wall-clock birth ids never order multiple generations (R2 P2-4)', () => {
    // Clock step-back shape from the R2 probe: the older pid 101 carries the
    // LARGER wall-clock birth micros value (2_000_000) than the newer pid 102
    // (1_000_000). Monotonic Linux ticks keep the strict ordering; the Darwin
    // unique-only mode must refuse to choose between candidates.
    const rewoundTicks = (p: number) => (p === 101 ? 2_000_000 : 1_000_000);
    expect(newestBotmuxListener([101, 102], () => true, rewoundTicks)).toBe(101);
    expect(newestBotmuxListener([101, 102], () => true, rewoundTicks, { requireUnique: true })).toBeNull();
    expect(newestBotmuxListener([1, 2, 3], () => true, p => p * 100, { requireUnique: true })).toBeNull();
    // A single attested candidate is always recoverable without ordering.
    expect(newestBotmuxListener([25514], () => true, () => 123, { requireUnique: true })).toBe(25514);
    expect(newestBotmuxListener([9], () => false, () => 5, { requireUnique: true })).toBeNull();
    // R4 (R3 review 6238185398): uniqueness is enforced on the RAW census
    // before fingerprint filtering. With two raw listeners where the second
    // fingerprint read fails (boolean reader -> false), the candidate set must
    // not shrink to a fake unique first pid; and a sole pid whose fingerprint
    // is unreadable must not be selected.
    expect(newestBotmuxListener([101, 102], p => p === 101, rewoundTicks, { requireUnique: true })).toBeNull();
    expect(newestBotmuxListener([200], () => false, () => 123, { requireUnique: true })).toBeNull();
  });

  it('socket file PRESENT + silent listener → wait, never cold-boot', () => {
    expect(decideBootDirective({ ...base, listeners: [7], filePresent: true }).mode).toBe('wait');
  });

  it('non-botmux listener with ENOENT → wait, never USR1/cold-boot', () => {
    expect(decideBootDirective({ ...base, listeners: [4242] }).mode).toBe('wait');
  });

  it('macOS tmux < 3.2 silent listener → wait + unprotected', () => {
    expect(decideBootDirective({ ...base, listeners: [7], filePresent: true, canSignalRecovery: false }))
      .toMatchObject({ mode: 'wait', unprotected: true });
  });

  it('macOS tmux >= 3.2 silent listener → protected wait', () => {
    expect(decideBootDirective({ ...base, listeners: [7], filePresent: true, supportsNoFork: true, canSignalRecovery: false }))
      .toMatchObject({ mode: 'wait', unprotected: false });
  });
});

describe('parseLsofListeners (macOS)', () => {
  it('matches a bound named socket by exact path and ignores connected-peer records', () => {
    const out = ['p4242', 'c...', 'n/private/tmp/u/tmux-501/botmux', 'p4300', 'c...', 'n->0x1234'].join('\n');
    expect(parseLsofListeners(out, '/tmp/u/tmux-501/botmux')).toEqual([4242]);
  });
  it('does not cross-match a sibling label sharing the directory', () => {
    expect(parseLsofListeners('p1\nn/private/tmp/u/tmux-501/botmux2', '/tmp/u/tmux-501/botmux')).toEqual([]);
  });
  it('real darwin shape: server pid (listen fd + accepted conn both named) matched; client pid (n-> peer) excluded', () => {
    // Captured on a darwin tmux 3.6a host: the server reports the path on BOTH
    // its listening fd and the accepted-connection fd; the client reports a
    // bare n->0x peer. Only the server pid is returned.
    const out = [
      'p64032', 'f6', 'n/private/tmp/probeX/tmux-501/probeX',
      'f7', 'n/private/tmp/probeX/tmux-501/probeX',
      'p64048', 'f3', 'n->0x6f343834',
    ].join('\n');
    expect(parseLsofListeners(out, '/tmp/probeX/tmux-501/probeX')).toEqual([64032]);
  });
  it('defensively strips a trailing " type=STREAM" produced by other lsof builds', () => {
    // Native macOS lsof emits the bare path; some other lsof builds append
    // ` type=STREAM`. The parser must still match the listener either way.
    const out = 'p555\nn/private/tmp/u/tmux-501/botmux type=STREAM\n';
    expect(parseLsofListeners(out, '/tmp/u/tmux-501/botmux')).toEqual([555]);
  });
  it('recognized run with records but no socket ON THIS PATH → empty (valid cold/residual read)', () => {
    // P0 guard: a parseable lsof output that simply lists other sockets must be
    // a legitimate empty list, NOT an unreadable census — otherwise a residual
    // socket file after kill-server/SIGKILL would block cold boot forever.
    const out = 'p7\nn/private/tmp/u/tmux-501/other-label\np8\nn->0xdead\n';
    expect(parseLsofListenerResult(out, '/tmp/u/tmux-501/botmux'))
      .toEqual({ pids: [], recognized: true });
  });
  it('output with no recognizable p/n records at all → recognized=false (dialect unknown)', () => {
    expect(parseLsofListenerResult('some unexpected lsof dialect\n???\n', '/tmp/u/tmux-501/botmux'))
      .toEqual({ pids: [], recognized: false });
    expect(parseLsofListenerResult('', '/tmp/u/tmux-501/botmux'))
      .toEqual({ pids: [], recognized: false });
  });
});

describe('tmuxSocketPath', () => {
  it('honours TMUX_TMPDIR when it names an existing directory, default name otherwise', () => {
    const dir = mkdtempSync(join(tmpdir(), 'guard-socketroot-'));
    try {
      expect(tmuxSocketPath({ TMUX_TMPDIR: dir }, 42, 'botmux')).toBe(`${realpathSync(dir)}/tmux-42/botmux`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(tmuxSocketPath({}, 42)).toBe('/tmp/tmux-42/default');
  });

  it('falls back to /tmp for a TMUX_TMPDIR tmux itself cannot resolve', () => {
    // tmux uses $TMUX_TMPDIR as ONE path and silently falls back to /tmp when
    // it does not name an existing directory. Probing the raw value instead
    // would inspect a socket no client ever talks to.
    const missing = join(tmpdir(), 'guard-missing-socketroot-');
    expect(tmuxSocketPath({ TMUX_TMPDIR: missing }, 42, 'botmux')).toBe('/tmp/tmux-42/botmux');
    expect(tmuxSocketPath({ TMUX_TMPDIR: `${missing}:/tmp` }, 42, 'botmux')).toBe('/tmp/tmux-42/botmux');
  });
});

describe('resolveBootDirective with a TMUX_TMPDIR tmux cannot resolve', () => {
  const missingRoot = join(tmpdir(), 'guard-diverged-socketroot-');
  // Where tmux really puts the socket for a $TMUX_TMPDIR that does not resolve.
  const realPath = `/tmp/tmux-${typeof process.getuid === 'function' ? process.getuid() : -1}/botmux`;
  const seam = (listenersAt: (path: string) => number[]) => ({
    env: { TMUX_TMPDIR: missingRoot },
    owner: { kind: 'connect-error' } as TmuxOwnerProbe,
    supportsNoFork: true,
    platform: 'linux' as NodeJS.Platform,
    listeningServerPids: (path: string) => listenersAt(path),
    socketFilePresent: () => false,
    isBotmuxListener: () => false,
    startTicks: () => null,
  });

  it('refuses to cold-boot next to a live server on the socket tmux really uses', () => {
    // The owner is unreachable and a listener is bound at the path tmux
    // actually uses. A cold start here forks a competing server, so the gate
    // must wait instead — proving it census-checks the SAME path tmux does.
    const directive = resolveBootDirective('botmux', seam(path => (path === realPath ? [4242] : [])));
    expect(directive.mode).toBe('wait');
  });

  it('cold-boots when nothing listens where tmux will look', () => {
    // Only the divergent raw path carries a listener; tmux will not use it.
    const directive = resolveBootDirective('botmux', seam(path => (path === realPath ? [] : [4242])));
    expect(directive.mode).toBe('spawn');
  });
});

describe('resolveBootDirective with a RELATIVE TMUX_TMPDIR and a differing cwd', () => {
  const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
  const work = mkdtempSync(join(tmpdir(), 'guard-relcwd-'));
  const other = mkdtempSync(join(tmpdir(), 'guard-relcwd-other-'));
  mkdirSync(join(work, 'rel'));
  // The gate must resolve `rel` the way the spawn does: against the LAUNCH
  // cwd (which has `rel`), not some other cwd (which has not).
  const cwdWithRel = realpathSync(work);
  const cwdWithoutRel = realpathSync(other);
  const relRoot = realpathSync(join(work, 'rel'));
  const realPath = join(relRoot, `tmux-${uid}`, 'botmux');
  const seam = (cwd: string, listenersAt: (path: string) => number[]) => ({
    env: { TMUX_TMPDIR: 'rel' },
    cwd,
    owner: { kind: 'connect-error' } as TmuxOwnerProbe,
    supportsNoFork: true,
    platform: 'linux' as NodeJS.Platform,
    listeningServerPids: (path: string) => listenersAt(path),
    socketFilePresent: () => false,
    isBotmuxListener: () => false,
    startTicks: () => null,
  });

  it('censuses the root the LAUNCH cwd resolves, so a live listener blocks the cold boot', () => {
    expect(resolveBootDirective('botmux', seam(cwdWithRel, path => (path === realPath ? [4242] : []))).mode)
      .toBe('wait');
  });

  it('still cold-boots when the launch cwd cannot resolve the value (tmux would use /tmp)', () => {
    // cwdWithoutRel has no `rel` child, so tmux itself would fall back to
    // /tmp — the gate must agree and not invent a root from another cwd.
    expect(resolveBootDirective('botmux', seam(cwdWithoutRel, path => (path === realPath ? [4242] : []))).mode)
      .toBe('spawn');
  });

  afterAll(() => {
    rmSync(work, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
  });
});

describe('tmuxSocketPathSpellings', () => {
  it('adds the realpath spelling through the deepest EXISTING ancestor', () => {
    // Cold-boot census state: tmux-<uid> does not exist yet, the ROOT is a
    // symlink. The canonical spelling must still be recognisable.
    const work = mkdtempSync(join(tmpdir(), 'guard-spell-'));
    try {
      const targetPath = join(work, 'target');
      mkdirSync(targetPath);
      const target = realpathSync(targetPath);
      const link = join(work, 'link');
      symlinkSync(target, link);
      const spellings = tmuxSocketPathSpellings(join(link, 'tmux-9', 'botmux'));
      expect(spellings.has(join(link, 'tmux-9', 'botmux'))).toBe(true);
      expect(spellings.has(join(target, 'tmux-9', 'botmux'))).toBe(true);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it('keeps the /tmp ↔ /private/tmp pair on every platform', () => {
    expect(tmuxSocketPathSpellings('/tmp/tmux-501/botmux').has('/private/tmp/tmux-501/botmux')).toBe(true);
    expect(tmuxSocketPathSpellings('/private/tmp/tmux-501/botmux').has('/tmp/tmux-501/botmux')).toBe(true);
  });
});

describe('parseLsofListenerResult uses the shared path spellings', () => {
  it('recognises a listener reported at the symlink TARGET while the gate computed the LINK spelling', () => {
    const work = mkdtempSync(join(tmpdir(), 'guard-lsof-'));
    try {
      const targetPath = join(work, 'target');
      mkdirSync(targetPath);
      const target = realpathSync(targetPath);
      const link = join(work, 'link');
      symlinkSync(target, link);
      // tmux-<uid> intentionally NOT created: the census runs before boot.
      const out = `p77\nn${join(target, 'tmux-501', 'botmux')}\n`;
      expect(parseLsofListenerResult(out, join(link, 'tmux-501', 'botmux')))
        .toEqual({ pids: [77], recognized: true });
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});

describe('recoverNewestBotmuxSocket (re-census immediately before SIGUSR1)', () => {
  const isBotmux = (p: number) => p === 4101 || p === 4202 || p === 4303;
  const ticks = new Map([[4101, 100], [4202, 200], [4303, 300]]);
  const seamFor = (census: () => number[] | null) => ({
    listeningServerPids: () => census(),
    isBotmuxListener: isBotmux,
    startTicks: (p: number) => ticks.get(p) ?? null,
  });

  it('sends USR1 while the path is ENOENT and the pid still listens as the newest bmx server', () => {
    const dir = mkdtempSync(join(tmpdir(), 'guard-recover-'));
    try {
      const sock = join(dir, 'sock'); // absent
      const sent: number[] = [];
      const ok = recoverNewestBotmuxSocket(sock, 'linux', 4202, {
        ...seamFor(() => [4101, 4202]),
        recreateSocket: p => sent.push(p),
      });
      expect(ok).toBe(true);
      expect(sent).toEqual([4202]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('withholds when a successor already (re)created the socket file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'guard-recover-'));
    try {
      const sock = join(dir, 'sock');
      writeFileSync(sock, '');
      const sent: number[] = [];
      const ok = recoverNewestBotmuxSocket(sock, 'linux', 4202, {
        ...seamFor(() => [4101, 4202]),
        recreateSocket: p => sent.push(p),
      });
      expect(ok).toBe(false);
      expect(sent).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('withholds when the expected pid stopped listening before the signal', () => {
    const dir = mkdtempSync(join(tmpdir(), 'guard-recover-'));
    try {
      const sock = join(dir, 'sock');
      const sent: number[] = [];
      const ok = recoverNewestBotmuxSocket(sock, 'linux', 4202, {
        ...seamFor(() => [4101]),
        recreateSocket: p => sent.push(p),
      });
      expect(ok).toBe(false);
      expect(sent).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('withholds when a NEWER botmux generation appeared between decision and signal', () => {
    const dir = mkdtempSync(join(tmpdir(), 'guard-recover-'));
    try {
      const sock = join(dir, 'sock');
      const sent: number[] = [];
      const ok = recoverNewestBotmuxSocket(sock, 'linux', 4202, {
        ...seamFor(() => [4101, 4202, 4303]),
        recreateSocket: p => sent.push(p),
      });
      expect(ok).toBe(false);
      expect(sent).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('withholds when expected pid lost its botmux fingerprint or its start-time generation changed', () => {
    const sent: number[] = [];
    expect(recoverNewestBotmuxSocket('/tmp/missing-sock', 'linux', 4202, {
      listeningServerPids: () => [4202],
      socketFilePresent: () => false,
      isBotmuxListener: () => false,
      startTicks: () => 200,
      expectedStartTicks: 200,
      recreateSocket: p => sent.push(p),
    })).toBe(false);

    expect(recoverNewestBotmuxSocket('/tmp/missing-sock', 'linux', 4202, {
      listeningServerPids: () => [4202],
      socketFilePresent: () => false,
      isBotmuxListener: () => true,
      startTicks: () => 999,
      expectedStartTicks: 200,
      recreateSocket: p => sent.push(p),
    })).toBe(false);

    expect(recoverNewestBotmuxSocket('/tmp/missing-sock', 'darwin', 4202, {
      listeningServerPids: () => [4202],
      socketFilePresent: () => false,
      isBotmuxListener: () => true,
      startTicks: () => null,
      requireStartTicks: true,
      recreateSocket: p => sent.push(p),
    })).toBe(false);
    expect(sent).toEqual([]);
  });

  it('returns false instead of throwing when the SIGUSR1 send fails with ESRCH/EPERM (R2 P2-2)', () => {
    for (const code of ['ESRCH', 'EPERM']) {
      expect(recoverNewestBotmuxSocket('/tmp/missing-sock', 'linux', 4202, {
        listeningServerPids: () => [4202],
        socketFilePresent: () => false,
        isBotmuxListener: () => true,
        startTicks: () => 200,
        expectedStartTicks: 200,
        recreateSocket: () => { throw Object.assign(new Error(`kill failed: ${code}`), { code }); },
      })).toBe(false);
    }
  });
});

describe('linuxListeningServerPids fail-closed on unmapped LISTEN inodes', () => {
  function syntheticFs(opts: {
    table: string;
    procEntries: string[];
    fdByPid: Record<string, string[] | 'eperm'>;
    linkByFd: Record<string, string>;
  }): LinuxCensusFs {
    return {
      readFileSync: () => opts.table,
      readdirSync: (path) => {
        if (path === '/proc') return opts.procEntries;
        const m = /^\/proc\/(\d+)\/fd$/.exec(path);
        if (!m) throw new Error(`unexpected readdir ${path}`);
        const entry = opts.fdByPid[m[1]];
        if (!entry || entry === 'eperm') {
          throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        }
        return entry;
      },
      readlinkSync: (path) => {
        const target = opts.linkByFd[path];
        if (!target) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        return target;
      },
      realpathSync: p => p,
    };
  }

  it('returns null (not []) when /proc/net/unix proves a LISTEN inode whose /proc/<pid>/fd is unreadable', () => {
    const fs = syntheticFs({
      table: PROC_TABLE,
      procEntries: ['100', '200'],
      fdByPid: { '100': 'eperm', '200': ['3'] },
      linkByFd: { '/proc/200/fd/3': 'socket:[999999]' },
    });
    expect(linuxListeningServerPids('/tmp/u/tmux-1001/botmux', fs)).toBeNull();
  });

  it('returns null when only one of two LISTEN inodes on the same path can be mapped to a pid', () => {
    const twoListeners = [
      'Num       RefCount Protocol Flags    Type St Inode Path',
      '0000000000000000: 00000002 00000000 00010000 0001 01 190164873 /tmp/u/tmux-1001/botmux',
      '0000000000000000: 00000002 00000000 00010000 0001 01 190164999 /tmp/u/tmux-1001/botmux',
    ].join('\n');
    const fs = syntheticFs({
      table: twoListeners,
      procEntries: ['100', '200'],
      fdByPid: { '100': ['6'], '200': 'eperm' },
      linkByFd: { '/proc/100/fd/6': 'socket:[190164873]' },
    });
    expect(linuxListeningServerPids('/tmp/u/tmux-1001/botmux', fs)).toBeNull();
  });

  it('returns matching pids once every LISTEN inode on the socket path is mapped', () => {
    const fs = syntheticFs({
      table: PROC_TABLE,
      procEntries: ['100', '200'],
      fdByPid: { '100': ['6'], '200': ['3'] },
      linkByFd: {
        '/proc/100/fd/6': 'socket:[190164873]',
        '/proc/200/fd/3': 'socket:[190178051]',
      },
    });
    expect(linuxListeningServerPids('/tmp/u/tmux-1001/botmux', fs)).toEqual([100]);
  });
});

describe('darwin SIGUSR1 recovery & birth-identity parsing', () => {
  it('parses libproc microsecond birth identities accurately and rejects malformed values', () => {
    expect(parseDarwinStartIdentityMicros('1796614283.000123')).toBe(1796614283000123);
    expect(parseDarwinStartIdentityMicros('1796614283.5')).toBe(1796614283500000);
    expect(parseDarwinStartIdentityMicros('0.000000')).toBe(0);
    expect(parseDarwinStartIdentityMicros(undefined)).toBeNull();
    expect(parseDarwinStartIdentityMicros('not-a-timestamp')).toBeNull();
    expect(parseDarwinStartIdentityMicros('1796614283.1234567')).toBeNull();
  });

  it('resolveBootDirective on darwin sends SIGUSR1 when ENOENT socket has a generation-attested botmux listener', () => {
    const sent: number[] = [];
    const directive = resolveBootDirective('botmux', {
      platform: 'darwin',
      owner: { kind: 'connect-error' },
      supportsNoFork: true,
      listeningServerPids: () => [25514],
      socketFilePresent: () => false,
      isBotmuxListener: p => p === 25514,
      startTicks: p => (p === 25514 ? 1796614283000123 : null),
      recreateSocket: p => sent.push(p),
    });
    expect(directive).toEqual({ mode: 'recreate-socket', pid: 25514 });
    expect(sent).toEqual([25514]);
  });

  it('resolveBootDirective on darwin withholds SIGUSR1 and waits if start-time proof is unavailable', () => {
    const sent: number[] = [];
    const directive = resolveBootDirective('botmux', {
      platform: 'darwin',
      owner: { kind: 'connect-error' },
      supportsNoFork: true,
      listeningServerPids: () => [25514],
      socketFilePresent: () => false,
      isBotmuxListener: p => p === 25514,
      startTicks: () => null,
      recreateSocket: p => sent.push(p),
    });
    expect(directive.mode).toBe('wait');
    expect(sent).toEqual([]);
  });

  it('resolveBootDirective on darwin with multiple listeners waits instead of ordering by wall-clock birth ids (R2 P2-4)', () => {
    const sent: number[] = [];
    const directive = resolveBootDirective('botmux', {
      platform: 'darwin',
      owner: { kind: 'connect-error' },
      supportsNoFork: true,
      listeningServerPids: () => [101, 102],
      socketFilePresent: () => false,
      isBotmuxListener: () => true,
      // Clock step-back: older pid 101 has the larger wall-clock birth value.
      startTicks: p => (p === 101 ? 2_000_000 : 1_000_000),
      recreateSocket: p => sent.push(p),
    });
    expect(directive.mode).toBe('wait');
    expect(sent).toEqual([]);
  });
});
