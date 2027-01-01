import { describe, it, expect } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  argvCarriesBotmuxSession,
  linuxListeningServerPids,
  newestBotmuxListener,
  parseLinuxCmdlineArgv,
  parseLinuxProcStatStartTicks,
  parseLsofListenerResult,
  parseProcNetUnix,
  probeTmuxOwner,
  procIsBotmuxListener,
  recoverNewestBotmuxSocket,
  resolveBootDirective,
  tmuxSocketPath,
  tmuxSocketPathSpellings,
  validateTmuxSocketName,
  type LinuxCensusFs,
} from '../src/core/tmux-server-guard.js';
import {
  isValidTmuxSocketName,
  preferredManagedTmuxSocket,
} from '../src/adapters/backend/tmux-socket.js';

function makeLinuxStat(comm: string, field22: string, extraTail = '0 0'): string {
  // Fields 3..21 (19 fields between `) ` and field 22 `starttime`).
  const middle = [
    'S', '1', '100', '100', '0', '-1', '4194304', '10', '0', '0',
    '0', '5', '2', '0', '0', '20', '0', '1', '0',
  ];
  return `4202 (${comm}) ${middle.join(' ')} ${field22}${extraTail ? ` ${extraTail}` : ''}\n`;
}

describe('socket name & uid validation (path traversal / option injection)', () => {
  it('accepts undefined, empty string, and safe single-segment labels', () => {
    expect(validateTmuxSocketName(undefined)).toBeUndefined();
    expect(validateTmuxSocketName('')).toBeUndefined();
    expect(validateTmuxSocketName('botmux')).toBe('botmux');
    expect(validateTmuxSocketName('bmx_work-1.2')).toBe('bmx_work-1.2');
  });

  it.each(['-', '--', '-L', '-S', '-foo'])('preserves the shared leading-dash label contract: %j', (label) => {
    expect(isValidTmuxSocketName(label)).toBe(true);
    expect(preferredManagedTmuxSocket({ BOTMUX_TMUX_SOCKET: label })).toBe(label);
    expect(validateTmuxSocketName(label)).toBe(label);
    expect(tmuxSocketPath({}, 501, label)).toBe(`/tmp/tmux-501/${label}`);
    expect(resolveBootDirective(label, {
      uid: 0,
      env: {},
      platform: 'linux',
      owner: { kind: 'no-server' },
      listeners: [],
      filePresent: false,
      supportsNoFork: true,
    })).toEqual({ mode: 'spawn', noFork: false });
  });

  it('uses an absolute socket path verbatim with -S semantics throughout the gate', () => {
    const socketPath = '/tmp/pr6665-absolute/socket';
    expect(validateTmuxSocketName(socketPath)).toBe(socketPath);
    expect(tmuxSocketPath({ TMUX_TMPDIR: '/ignored' }, 501, socketPath)).toBe(socketPath);

    const censusPaths: string[] = [];
    expect(resolveBootDirective(socketPath, {
      uid: 0,
      env: { TMUX_TMPDIR: '/ignored' },
      platform: 'linux',
      owner: { kind: 'no-server' },
      listeningServerPids: (path) => {
        censusPaths.push(path);
        return [];
      },
      filePresent: false,
      supportsNoFork: true,
    })).toEqual({ mode: 'spawn', noFork: false });
    expect(censusPaths).toEqual([socketPath]);
  });

  it.each([
    '../tmux-0/default',
    '../../etc/passwd',
    '/',
    '/tmp/',
    '/tmp/../socket',
    '/tmp/socket path',
    '/tmp/socket\npath',
    '/tmp/socket\0path',
    'a/b',
    'a\\b',
    'botmux\0evil',
    'bot mux',
    'bot\tmux',
    'bot\nmux',
    'bot\x07mux',
    '.',
    '..',
  ])('rejects unsafe socketName %j with RangeError', (badName) => {
    expect(() => validateTmuxSocketName(badName)).toThrow(RangeError);
    expect(() => tmuxSocketPath({}, 501, badName)).toThrow(RangeError);
  });

  it('rejects invalid uid values in tmuxSocketPath and accepts uid 0+', () => {
    for (const badUid of [-1, -501, Number.NaN, Number.POSITIVE_INFINITY, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => tmuxSocketPath({}, badUid, 'botmux')).toThrow(RangeError);
    }
    expect(tmuxSocketPath({}, 0, 'botmux')).toBe('/tmp/tmux-0/botmux');
    expect(tmuxSocketPath({}, 501, '')).toBe('/tmp/tmux-501/default');
  });

  it('probeTmuxOwner returns unknown without executing tmux when socketName is invalid', () => {
    const dir = mkdtempSync(join(tmpdir(), 'guard-probe-invalid-'));
    try {
      const marker = join(dir, 'invoked');
      const fakeTmux = join(dir, 'tmux');
      writeFileSync(fakeTmux, `#!/bin/sh\necho ran > "${marker}"\necho 99999\n`);
      chmodSync(fakeTmux, 0o755);

      const env = { ...process.env, PATH: `${dir}:/usr/bin:/bin` };
      expect(probeTmuxOwner('../tmux-0/default', env)).toEqual({ kind: 'unknown' });
      expect(probeTmuxOwner('a/b', env)).toEqual({ kind: 'unknown' });
      // Prove the fake tmux binary was never spawned.
      let invoked = false;
      try {
        realpathSync(marker);
        invoked = true;
      } catch {
        invoked = false;
      }
      expect(invoked).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolveBootDirective fails closed on invalid socketName/uid but preserves valid leading-dash labels', () => {
    const badNameDir = resolveBootDirective('../tmux-0/default', {
      owner: { kind: 'no-server' },
      listeners: [],
      filePresent: false,
      supportsNoFork: true,
      platform: 'linux',
    });
    expect(badNameDir.mode).toBe('wait');

    const leadingDashDir = resolveBootDirective('-S', {
      env: { BOTMUX_DISABLE_TMUX_ANTI_FORK: '1' },
      owner: { kind: 'no-server' },
      listeners: [],
      platform: 'linux',
    });
    expect(leadingDashDir).toEqual({ mode: 'spawn', noFork: false });

    const negUidDir = resolveBootDirective('botmux', {
      uid: -1,
      owner: { kind: 'no-server' },
      listeners: [],
      filePresent: false,
      supportsNoFork: true,
      platform: 'linux',
    });
    expect(negUidDir.mode).toBe('wait');
  });
});

describe('structured botmux tmux argv fingerprinting', () => {
  it('parses Linux NUL-delimited /proc/<pid>/cmdline without flattening spaces', () => {
    expect(parseLinuxCmdlineArgv('')).toEqual([]);
    expect(parseLinuxCmdlineArgv('\0\0')).toEqual([]);
    expect(parseLinuxCmdlineArgv('tmux\0new-session\0-s\0personal\0sh -c "grep -s bmx-12345678"\0')).toEqual([
      'tmux',
      'new-session',
      '-s',
      'personal',
      'sh -c "grep -s bmx-12345678"',
    ]);
  });

  it('recognizes authentic botmux tmux new-session commands on Linux and macOS', () => {
    expect(argvCarriesBotmuxSession([
      '/usr/bin/tmux', '-L', 'botmux', '-N', 'new-session', '-d', '-s', 'bmx-12345678', '-x', '80', '-y', '24',
    ])).toBe(true);
    expect(argvCarriesBotmuxSession([
      'tmux', '-uLbotmux', 'new', '-dsbmx-diag-deadbeef', '--', '/bin/sh', '-c', 'echo hi',
    ])).toBe(true);
    expect(argvCarriesBotmuxSession([
      'tmux', '-S', '/tmp/tmux-1001/botmux', 'new-session', '-d', '-P', '-F', '#{pid} #{session_id}',
      '-s', 'bmx-reap-bootstrap-42', '-x', '80', '-y', '24',
    ])).toBe(true);
    // Flattened macOS `ps` output including botmux's multi-token -F format string.
    expect(argvCarriesBotmuxSession(
      '/opt/homebrew/bin/tmux -L botmux new-session -d -P -F #{pid} #{session_id} #{session_created} #{pane_id} #{pane_pid} -s bmx-12345678 -x 80 -y 24 -- /usr/bin/env bash',
    )).toBe(true);
    expect(argvCarriesBotmuxSession(
      '/opt/homebrew/bin/tmux -2 -u -L botmux new-session -d -s bmx-reap-bootstrap-7 -x 80 -y 24',
    )).toBe(true);
  });

  it('recognizes the exact no-fork and instance-binding launch shapes emitted by botmux', () => {
    expect(argvCarriesBotmuxSession(
      '/bin/tmux -L botmux -N new-session -d -P -F #{pid} #{session_id} #{session_created} #{pane_id} #{pane_pid} -s bmx-12345678 -x 160 -y 50 -e BOTMUX_CODEX_INSTANCE_BINDING=binding-a -- /usr/bin/env bash',
    )).toBe(true);
    expect(argvCarriesBotmuxSession(
      '/bin/tmux -S /tmp/tmux-501/botmux new-session -d -s bmx-diag-deadbeef -x 80 -y 24 -- /bin/bash',
    )).toBe(true);
  });

  it('rejects non-tmux processes and spoofed arguments after -- or positional shell commands', () => {
    // Non-tmux binaries carrying the exact substring must be rejected.
    expect(argvCarriesBotmuxSession('node server.js new-session -s bmx-12345678')).toBe(false);
    expect(argvCarriesBotmuxSession(['node', 'server.js', 'new-session', '-s', 'bmx-12345678'])).toBe(false);
    expect(argvCarriesBotmuxSession(['python3', '-c', 'new-session -s bmx-12345678'])).toBe(false);
    expect(argvCarriesBotmuxSession('/usr/local/bin/tmux-wrapper new-session -s bmx-12345678')).toBe(false);

    // User tmux sessions whose pane command mentions `-s bmx-<8hex>` must be rejected.
    expect(argvCarriesBotmuxSession([
      'tmux', 'new-session', '-s', 'personal', 'sh -c "grep -s bmx-12345678"',
    ])).toBe(false);
    expect(argvCarriesBotmuxSession(
      'tmux new-session -s personal sh -c "grep -s bmx-12345678"',
    )).toBe(false);
    expect(argvCarriesBotmuxSession(['tmux', 'new-session', '--', '-s', 'bmx-12345678'])).toBe(false);
    expect(argvCarriesBotmuxSession(['tmux', 'new-session', 'sh', '-c', 'grep -s bmx-12345678'])).toBe(false);
    expect(argvCarriesBotmuxSession(['tmux', 'new-session', '-s', 'bmx-12345678', '-s', 'personal'])).toBe(false);

    // Non-new-session subcommands, global -c, and malformed session names.
    expect(argvCarriesBotmuxSession(['tmux', 'kill-session', '-s', 'bmx-12345678'])).toBe(false);
    expect(argvCarriesBotmuxSession(['tmux', '-c', 'new-session -s bmx-12345678'])).toBe(false);
    expect(argvCarriesBotmuxSession(['tmux', 'new-session', '-s', 'bmx-12345678-extra'])).toBe(false);
    expect(argvCarriesBotmuxSession(['tmux', 'new-session', '-s', 'bmx-nothex!!'])).toBe(false);
  });

  it('fails closed when flattened text inside -n or -F could be reinterpreted as a botmux -s option', () => {
    const windowNameArgv = ['tmux', 'new-session', '-d', '-n', 'foo -sbmx-deadbeef'];
    const flattenedWindowName = 'tmux new-session -d -n foo -sbmx-deadbeef';
    expect(argvCarriesBotmuxSession(windowNameArgv)).toBe(false);
    expect(argvCarriesBotmuxSession(flattenedWindowName)).toBe(false);
    expect(procIsBotmuxListener(4202, 'darwin', {
      readDarwinCommand: () => flattenedWindowName,
    })).toBe(false);

    const formatArgv = [
      'tmux', 'new-session', '-d', '-P', '-F', '#{pid} #{session_id} -s bmx-12345678', '-x', '80', '-y', '24',
    ];
    const flattenedFormat = 'tmux new-session -d -P -F #{pid} #{session_id} -s bmx-12345678 -x 80 -y 24';
    expect(argvCarriesBotmuxSession(formatArgv)).toBe(false);
    expect(argvCarriesBotmuxSession(flattenedFormat)).toBe(false);
    expect(procIsBotmuxListener(4202, 'darwin', {
      readDarwinCommand: () => flattenedFormat,
    })).toBe(false);

    for (const flattened of [flattenedWindowName, flattenedFormat]) {
      const sent: number[] = [];
      expect(recoverNewestBotmuxSocket('/tmp/missing-sock', 'darwin', 4202, {
        listeningServerPids: () => [4202],
        socketFilePresent: () => false,
        isBotmuxListener: pid => procIsBotmuxListener(pid, 'darwin', { readDarwinCommand: () => flattened }),
        startTicks: () => 123456,
        expectedStartTicks: 123456,
        requireStartTicks: true,
        recreateSocket: pid => { sent.push(pid); },
      })).toBe(false);
      expect(sent).toEqual([]);
    }
  });

  it('procIsBotmuxListener uses exact NUL boundaries on Linux, checks binary on macOS, and blocks pid <= 1', () => {
    let called = false;
    expect(procIsBotmuxListener(1, 'linux', { readLinuxCmdline: () => { called = true; return 'tmux\0new-session\0-s\0bmx-12345678\0'; } })).toBe(false);
    expect(procIsBotmuxListener(0, 'darwin', { readDarwinCommand: () => { called = true; return 'tmux new-session -s bmx-12345678'; } })).toBe(false);
    expect(called).toBe(false);

    expect(procIsBotmuxListener(4202, 'linux', {
      readLinuxCmdline: () => 'tmux\0new-session\0-s\0personal\0sh -c "grep -s bmx-12345678"\0',
    })).toBe(false);
    expect(procIsBotmuxListener(4202, 'linux', {
      readLinuxCmdline: () => 'python3\0-c\0new-session -s bmx-12345678\0',
    })).toBe(false);
    expect(procIsBotmuxListener(4202, 'linux', {
      readLinuxCmdline: () => '/usr/bin/tmux\0-L\0botmux\0new-session\0-d\0-s\0bmx-12345678\0',
    })).toBe(true);
    expect(procIsBotmuxListener(4202, 'darwin', {
      readDarwinCommand: () => 'node server.js new-session -s bmx-12345678',
    })).toBe(false);
    expect(procIsBotmuxListener(4202, 'darwin', {
      readDarwinCommand: () => '/opt/homebrew/bin/tmux -L botmux new-session -d -s bmx-12345678 -x 80 -y 24',
    })).toBe(true);
  });
});

describe('PID <= 1 signal fence, newestBotmuxListener validation & SIGUSR1 TOCTOU hardening', () => {
  it('recoverNewestBotmuxSocket refuses PID <= 1 and non-safe integers without probing or signalling', () => {
    const sent: number[] = [];
    let censusCalled = false;
    for (const badPid of [0, -1, -4202, 1, Number.NaN, Number.POSITIVE_INFINITY, 2.5, Number.MAX_SAFE_INTEGER + 1]) {
      const ok = recoverNewestBotmuxSocket('/tmp/missing-sock', 'linux', badPid, {
        listeningServerPids: () => { censusCalled = true; return [badPid]; },
        socketFilePresent: () => false,
        isBotmuxListener: () => true,
        startTicks: () => 200,
        recreateSocket: p => sent.push(p),
      });
      expect(ok).toBe(false);
    }
    expect(censusCalled).toBe(false);
    expect(sent).toEqual([]);
  });

  it('newestBotmuxListener deduplicates repeated PIDs, rejects <= 0 / non-safe PIDs, and rejects negative/unsafe ticks', () => {
    // Duplicate PID in census should not look like a tie or multi-candidate set.
    expect(newestBotmuxListener([4101, 4101], p => p === 4101, () => 200)).toBe(4101);
    expect(newestBotmuxListener([4101, 4101], p => p === 4101, () => 200, { requireUnique: true })).toBe(4101);

    // Invalid PIDs in the list fail closed.
    expect(newestBotmuxListener([4101, 0], () => true, () => 200)).toBeNull();
    expect(newestBotmuxListener([4101, -1], () => true, () => 200)).toBeNull();
    expect(newestBotmuxListener([4101, 1.5], () => true, () => 200)).toBeNull();
    expect(newestBotmuxListener([Number.NaN], () => true, () => 200)).toBeNull();

    // Negative or non-safe startTicks fail closed.
    expect(newestBotmuxListener([4101, 4202], () => true, p => (p === 4101 ? -1 : 200))).toBeNull();
    expect(newestBotmuxListener([4101, 4202], () => true, p => (p === 4101 ? 1.5 : 200))).toBeNull();
    expect(newestBotmuxListener([4101, 4202], () => true, p => (p === 4101 ? Number.MAX_SAFE_INTEGER + 1 : 200))).toBeNull();
  });

  it('recoverNewestBotmuxSocket fails closed when expectedStartTicks is explicitly null (prevents PID-reuse bypass)', () => {
    const sent: number[] = [];
    expect(recoverNewestBotmuxSocket('/tmp/missing-sock', 'linux', 4202, {
      listeningServerPids: () => [4202],
      socketFilePresent: () => false,
      isBotmuxListener: () => true,
      startTicks: () => 999,
      expectedStartTicks: null,
      recreateSocket: p => sent.push(p),
    })).toBe(false);

    expect(recoverNewestBotmuxSocket('/tmp/missing-sock', 'linux', 4202, {
      listeningServerPids: () => [4202],
      socketFilePresent: () => false,
      isBotmuxListener: () => true,
      startTicks: () => -5,
      expectedStartTicks: -5,
      recreateSocket: p => sent.push(p),
    })).toBe(false);
    expect(sent).toEqual([]);
  });

  it('recoverNewestBotmuxSocket re-reads identity/generation and re-verifies ENOENT immediately before SIGUSR1', () => {
    const sent: number[] = [];
    let fileExists = false;
    let botmuxCalls = 0;
    let tickCalls = 0;

    const raced = recoverNewestBotmuxSocket('/tmp/missing-sock', 'linux', 4202, {
      listeningServerPids: () => [4101, 4202],
      socketFilePresent: () => fileExists,
      isBotmuxListener: (p) => {
        if (p === 4202) {
          botmuxCalls += 1;
          // The successor rebinds only once the final expected-pid fingerprint
          // read begins; an implementation without that read would signal.
          if (botmuxCalls >= 3) fileExists = true;
        }
        return true;
      },
      startTicks: (p) => {
        if (p === 4202) tickCalls += 1;
        return p === 4101 ? 100 : 200;
      },
      expectedStartTicks: 200,
      recreateSocket: p => sent.push(p),
    });
    expect(raced).toBe(false);
    expect(sent).toEqual([]);
    expect(botmuxCalls).toBeGreaterThan(1);
    expect(tickCalls).toBeGreaterThan(1);
  });

  it('recoverNewestBotmuxSocket rejects a PID whose fingerprint changes after the first read', () => {
    const sent: number[] = [];
    let fingerprintCalls = 0;
    expect(recoverNewestBotmuxSocket('/tmp/missing-sock', 'linux', 4202, {
      listeningServerPids: () => [4202],
      socketFilePresent: () => false,
      isBotmuxListener: () => {
        fingerprintCalls += 1;
        return fingerprintCalls === 1;
      },
      startTicks: () => 200,
      expectedStartTicks: 200,
      recreateSocket: p => sent.push(p),
    })).toBe(false);
    expect(fingerprintCalls).toBeGreaterThan(1);
    expect(sent).toEqual([]);
  });

  it('recoverNewestBotmuxSocket rejects a PID whose generation changes after the first attestation', () => {
    const sent: number[] = [];
    let tickCalls = 0;
    expect(recoverNewestBotmuxSocket('/tmp/missing-sock', 'linux', 4202, {
      listeningServerPids: () => [4202],
      socketFilePresent: () => false,
      isBotmuxListener: () => true,
      startTicks: () => {
        tickCalls += 1;
        return tickCalls === 1 ? 200 : 201;
      },
      expectedStartTicks: 200,
      recreateSocket: p => sent.push(p),
    })).toBe(false);
    expect(tickCalls).toBeGreaterThan(1);
    expect(sent).toEqual([]);
  });

  it('resolveBootDirective forwards seam.listeners and seam.filePresent into recovery without touching host fs', () => {
    const sent: number[] = [];
    const directive = resolveBootDirective('botmux', {
      platform: 'linux',
      owner: { kind: 'connect-error' },
      supportsNoFork: true,
      listeners: [4202],
      filePresent: false,
      isBotmuxListener: p => p === 4202,
      startTicks: p => (p === 4202 ? 500 : null),
      recreateSocket: p => sent.push(p),
    });
    expect(directive).toEqual({ mode: 'recreate-socket', pid: 4202 });
    expect(sent).toEqual([4202]);

    // When startTicks is unavailable on Linux, recovery aborts fail-closed with unprotected populated.
    const aborted = resolveBootDirective('botmux', {
      platform: 'linux',
      owner: { kind: 'connect-error' },
      supportsNoFork: false,
      canSignalRecovery: true,
      listeners: [4202],
      filePresent: false,
      isBotmuxListener: p => p === 4202,
      startTicks: () => null,
      recreateSocket: p => sent.push(p),
    });
    expect(aborted).toMatchObject({ mode: 'wait', unprotected: false });
    expect(sent).toEqual([4202]);
  });
});

describe('tmuxSocketPathSpellings normalization, symlink mirroring & bounded ancestor walk', () => {
  it('mirrors /tmp <-> /private/tmp on resolved symlink targets as well as raw paths', () => {
    const spellingsToPrivate = tmuxSocketPathSpellings(
      '/var/custom-link/tmux-501/botmux',
      (p) => {
        if (p === '/var/custom-link') return '/private/tmp/bmx-target';
        throw new Error('ENOENT');
      },
    );
    expect(spellingsToPrivate.has('/var/custom-link/tmux-501/botmux')).toBe(true);
    expect(spellingsToPrivate.has('/private/tmp/bmx-target/tmux-501/botmux')).toBe(true);
    expect(spellingsToPrivate.has('/tmp/bmx-target/tmux-501/botmux')).toBe(true);

    const spellingsToTmp = tmuxSocketPathSpellings(
      '/var/custom-link/tmux-501/botmux',
      (p) => {
        if (p === '/var/custom-link') return '/tmp/bmx-target';
        throw new Error('ENOENT');
      },
    );
    expect(spellingsToTmp.has('/tmp/bmx-target/tmux-501/botmux')).toBe(true);
    expect(spellingsToTmp.has('/private/tmp/bmx-target/tmux-501/botmux')).toBe(true);
  });

  it('normalizes redundant slashes and matches lsof via real symlink to /tmp or /private/tmp', () => {
    const spellings = tmuxSocketPathSpellings('/tmp//u///tmux-501//botmux', (p) => {
      throw new Error(`unresolvable ${p}`);
    });
    expect(spellings.has('/tmp/u/tmux-501/botmux')).toBe(true);
    expect(spellings.has('/private/tmp/u/tmux-501/botmux')).toBe(true);

    const work = mkdtempSync(join(tmpdir(), 'guard-mirror-'));
    try {
      const target = join(work, 'target');
      mkdirSync(target);
      const realTarget = realpathSync(target);
      const link = join(work, 'link');
      symlinkSync(realTarget, link);
      // Verify /tmp <-> /private/tmp mirror works end-to-end when target lives under /private/tmp or /tmp.
      const mirrorPath = realTarget.startsWith('/private/tmp/')
        ? realTarget.slice('/private'.length)
        : realTarget.startsWith('/tmp/')
          ? `/private${realTarget}`
          : realTarget;
      const out = `p88\nn${join(mirrorPath, 'tmux-501', 'botmux')}\n`;
      expect(parseLsofListenerResult(out, join(link, 'tmux-501', 'botmux')))
        .toEqual({ pids: [88], recognized: true });
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it('terminates the ancestor realpath walk before exhausting a pathological input', () => {
    let calls = 0;
    const segmentCount = 400;
    const deep = `/${Array.from({ length: segmentCount }, (_, i) => `d${i}`).join('/')}/botmux`;
    const spellings = tmuxSocketPathSpellings(deep, () => {
      calls += 1;
      throw new Error('ENOENT');
    });
    expect(calls).toBeGreaterThan(0);
    expect(calls).toBeLessThan(segmentCount);
    expect(spellings.has(deep)).toBe(true);
  });
});

describe('parseLsofListenerResult hardening', () => {
  it('marks the whole census unrecognized on any invalid p record, even after a valid pair', () => {
    const out = [
      'p100',
      'n/private/tmp/u/tmux-501/other',
      'pBAD',
      'n/private/tmp/u/tmux-501/botmux',
      'p1e2',
      'n/private/tmp/u/tmux-501/botmux',
      'p0x64',
      'n/private/tmp/u/tmux-501/botmux',
      'p0',
      'n/private/tmp/u/tmux-501/botmux',
      'p9007199254740993',
      'n/private/tmp/u/tmux-501/botmux',
    ].join('\n');
    expect(parseLsofListenerResult(out, '/tmp/u/tmux-501/botmux')).toEqual({
      pids: [],
      recognized: false,
    });
  });

  it('treats truncated p-only output without any n record as unrecognized (fail closed)', () => {
    expect(parseLsofListenerResult('p4242\nc...\n', '/tmp/u/tmux-501/botmux')).toEqual({
      pids: [],
      recognized: false,
    });
    expect(parseLsofListenerResult('pBAD\nn/private/tmp/u/tmux-501/botmux\n', '/tmp/u/tmux-501/botmux')).toEqual({
      pids: [],
      recognized: false,
    });
  });

  it('handles CRLF line endings cleanly', () => {
    const out = 'p4242\r\nc...\r\nn/private/tmp/u/tmux-501/botmux\r\n';
    expect(parseLsofListenerResult(out, '/tmp/u/tmux-501/botmux')).toEqual({
      pids: [4242],
      recognized: true,
    });
  });
});

describe('Linux /proc/net/unix and /proc/<pid>/stat parsing hardening', () => {
  it('parseLinuxProcStatStartTicks extracts field 22 accurately and fails closed on corrupt/truncated stat', () => {
    expect(parseLinuxProcStatStartTicks(makeLinuxStat('tmux: server', '123456'))).toBe(123456);
    expect(parseLinuxProcStatStartTicks(makeLinuxStat('tmux (inner))', '0', ''))).toBe(0);

    // Missing `)` or `(` or space after `)`.
    expect(parseLinuxProcStatStartTicks('4202 (tmux S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20')).toBeNull();
    expect(parseLinuxProcStatStartTicks('4202 tmux) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20')).toBeNull();
    expect(parseLinuxProcStatStartTicks('4202 (tmux)S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20')).toBeNull();
    expect(parseLinuxProcStatStartTicks('4202 (tmux)')).toBeNull();

    // Empty / truncated / non-digit / negative / unsafe field 22 (must NOT coerce "" to 0).
    expect(parseLinuxProcStatStartTicks(makeLinuxStat('tmux', '', ''))).toBeNull();
    expect(parseLinuxProcStatStartTicks('4202 (tmux) S 1 2 3')).toBeNull();
    expect(parseLinuxProcStatStartTicks(makeLinuxStat('tmux', '-1'))).toBeNull();
    expect(parseLinuxProcStatStartTicks(makeLinuxStat('tmux', '12.5'))).toBeNull();
    expect(parseLinuxProcStatStartTicks(makeLinuxStat('tmux', '1e5'))).toBeNull();
    expect(parseLinuxProcStatStartTicks(makeLinuxStat('tmux', '9007199254740993'))).toBeNull();
  });

  it('parseProcNetUnix strips CRLF/trailing spaces, preserves internal spaces, and rejects invalid flags/inode=0', () => {
    const table = [
      'Num       RefCount Protocol Flags    Type St Inode Path\r',
      '00000000: 00000002 00000000 00010000 0001 01 190164873 /tmp/my  dir/tmux-1001/botmux   \r',
      '00000000: 00000002 00000000 00010000 0001 01 0 /tmp/u/tmux-1001/botmux\r',
      '00000000: 00000002 00000000 00010000xyz 0001 01 190164874 /tmp/u/tmux-1001/botmux\r',
      '00000000: 00000002 00000000 00010000 0001 01 abc /tmp/u/tmux-1001/botmux\r',
    ].join('\n');
    expect(parseProcNetUnix(table)).toEqual([
      { inode: '190164873', path: '/tmp/my  dir/tmux-1001/botmux', listening: true },
    ]);
  });

  it('linuxListeningServerPids fails closed on empty or unrecognizable /proc/net/unix and matches CRLF/trailing-space rows', () => {
    const makeFs = (table: string, linkByFd: Record<string, string> = {}): LinuxCensusFs => ({
      readFileSync: () => table,
      readdirSync: (p) => (p === '/proc' ? ['202'] : ['4']),
      readlinkSync: (p) => linkByFd[p] ?? 'socket:[999]',
      realpathSync: p => p,
    });

    // Empty or garbage /proc/net/unix must fail closed (null), never [] (cold boot).
    expect(linuxListeningServerPids('/tmp/u/tmux-1001/botmux', makeFs(''))).toBeNull();
    expect(linuxListeningServerPids('/tmp/u/tmux-1001/botmux', makeFs('corrupt garbage\n???\n'))).toBeNull();

    const malformedListenerWithHeader = [
      'Num       RefCount Protocol Flags    Type St Inode Path',
      '00000000: 00000002 00000000 00010000xyz 0001 01 120 /tmp/u/tmux-1001/botmux',
    ].join('\n');
    expect(linuxListeningServerPids('/tmp/u/tmux-1001/botmux', makeFs(malformedListenerWithHeader))).toBeNull();
    const validRowPlusGarbage = [
      'Num       RefCount Protocol Flags    Type St Inode Path',
      '00000000: 00000002 00000000 00010000 0001 01 120 /tmp/u/tmux-1001/other',
      'truncated row',
    ].join('\n');
    expect(linuxListeningServerPids('/tmp/u/tmux-1001/botmux', makeFs(validRowPlusGarbage))).toBeNull();

    // Sockets waiting for accept, or being closed, have inode 0. They belong to
    // any process on the host and say nothing about our listener.
    const withInodelessSockets = [
      'Num       RefCount Protocol Flags    Type St Inode Path',
      'ffff8ede9d711540: 00000003 00000000 00000000 0001 02     0 /tmp/u/tmux-1001/botmux',
      'ffff8ece1276bb80: 00000002 00000000 00000000 0000 04     0',
      '00000000: 00000002 00000000 00010000 0001 01 120 /tmp/u/tmux-1001/botmux',
    ];
    const owner = { '/proc/202/fd/4': 'socket:[120]' };
    expect(linuxListeningServerPids('/tmp/u/tmux-1001/botmux', makeFs(withInodelessSockets.join('\n'), owner))).toEqual([202]);
    expect(linuxListeningServerPids('/tmp/u/tmux-1001/botmux', makeFs(withInodelessSockets.slice(0, 3).join('\n')))).toEqual([]);
    // A listener always has an inode, so a listening row without one is corrupt.
    const listenerWithoutInode = '00000000: 00000002 00000000 00010000 0001 01 0 /tmp/u/tmux-1001/botmux';
    expect(linuxListeningServerPids('/tmp/u/tmux-1001/botmux', makeFs([...withInodelessSockets, listenerWithoutInode].join('\n'), owner))).toBeNull();

    // Valid header with zero rows is a legitimate cold start ([]).
    expect(linuxListeningServerPids(
      '/tmp/u/tmux-1001/botmux',
      makeFs('Num       RefCount Protocol Flags    Type St Inode Path\n'),
    )).toEqual([]);

    // Listening row with CRLF and trailing spaces maps cleanly to owning PID.
    const crlfTable = [
      'Num       RefCount Protocol Flags    Type St Inode Path\r',
      '00000000: 00000002 00000000 00010000 0001 01 120 /tmp/u/tmux-1001/botmux   \r',
    ].join('\n');
    expect(linuxListeningServerPids(
      '/tmp/u/tmux-1001/botmux',
      makeFs(crlfTable, { '/proc/202/fd/4': 'socket:[120]' }),
    )).toEqual([202]);
  });
});
