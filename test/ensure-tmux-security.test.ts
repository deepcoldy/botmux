import { describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildTmuxExactEnvReadCommand,
  cleanupTmuxProbeSocket,
  probeTmuxFunctional,
  readRegularFileNoFollow,
  scrubTmuxServerGlobalEnv,
  tmuxEnv,
} from '../src/setup/ensure-tmux.js';

const tmuxAvailable = (() => {
  try {
    execFileSync('tmux', ['-V'], { stdio: 'ignore', env: tmuxEnv() });
    return true;
  } catch {
    return false;
  }
})();

const hasPosixUid = typeof process.getuid === 'function';

async function listenUnixSocket(socketPath: string): Promise<Server> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  return server;
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>(resolve => server.close(() => resolve()));
}

function withEnv<T>(overrides: Record<string, string | undefined>, fn: () => T): T {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of previous.entries()) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe('buildTmuxExactEnvReadCommand()', () => {
  it('enforces umask 077 and noclobber on a valid variable and path', () => {
    const cmd = buildTmuxExactEnvReadCommand('GIT_CONFIG_VALUE_0', '/tmp/bmx-tmux-env-abc/0123456789abcdef01234567');
    expect(cmd).toBeDefined();
    expect(cmd!.startsWith('umask 077;')).toBe(true);
    expect(cmd).toContain('set -C;');
    expect(cmd).toContain('printf %s "$GIT_CONFIG_VALUE_0"');
    expect(cmd).toContain("> '/tmp/bmx-tmux-env-abc/0123456789abcdef01234567'");
  });

  it('escapes every # to ## so tmux run-shell cannot expand #{...} or #(...)', () => {
    const injectedPath = '/tmp/dir#(id)#{version}##tail/out';
    const cmd = buildTmuxExactEnvReadCommand('GIT_CONFIG_VALUE_1', injectedPath);
    expect(cmd).toBeDefined();
    expect(cmd).toContain("> '/tmp/dir##(id)##{version}####tail/out'");
    // No unescaped odd-length `#` sequence may survive into tmux format_expand.
    const runs = cmd!.match(/#+/g) ?? [];
    expect(runs.length).toBeGreaterThan(0);
    for (const run of runs) {
      expect(run.length % 2).toBe(0);
    }
  });

  it.each([
    ['empty name', '', '/tmp/ok'],
    ['leading digit', '1VAR', '/tmp/ok'],
    ['shell separator', 'FOO;id', '/tmp/ok'],
    ['command substitution', 'FOO$(id)', '/tmp/ok'],
    ['tmux format char in name', 'FOO#bar', '/tmp/ok'],
    ['empty output path', 'FOO', ''],
    ['single quote in path', 'FOO', "/tmp/a'b/out"],
    ['newline in path', 'FOO', '/tmp/a\nb/out'],
    ['carriage return in path', 'FOO', '/tmp/a\rb/out'],
    ['null byte in path', 'FOO', '/tmp/a\0b/out'],
    ['tab in path', 'FOO', '/tmp/a\tb/out'],
    ['ESC control char in path', 'FOO', '/tmp/a\x1bb/out'],
    ['DEL control char in path', 'FOO', '/tmp/a\x7fb/out'],
  ])('rejects unsafe input: %s', (_label, name, outputPath) => {
    expect(buildTmuxExactEnvReadCommand(name, outputPath)).toBeUndefined();
  });

  it.skipIf(!tmuxAvailable)(
    'executes safely inside real tmux run-shell with #(cmd) and #{version} in the output path and writes 0600',
    () => {
      const base = realpathSync(mkdtempSync(join(tmpdir(), 'bmx-cmd-fmt-')));
      const marker = join(base, 'injected-marker');
      const trickyDir = join(base, 'dir#(touch $BMX_PWN_MARKER)#{version}');
      mkdirSync(trickyDir, { mode: 0o700 });
      const outFile = join(trickyDir, 'exact-out');
      const sock = `bmx-fmt-verify-${process.pid}-${Date.now()}`;
      const secretValue = 'line1 # #{version} #(id)\n张三=secret-token';
      const serverEnv: NodeJS.ProcessEnv = {
        ...tmuxEnv(),
        BMX_PWN_MARKER: marker,
        GIT_CONFIG_VALUE_0: secretValue,
      };
      try {
        const boot = spawnSync('tmux', ['-L', sock, 'new-session', '-d', '-s', 'holder', '--', '/bin/sh', '-c', 'sleep 30'], {
          env: serverEnv,
          encoding: 'utf-8',
          timeout: 10_000,
        });
        expect(boot.status, boot.stderr).toBe(0);

        const cmd = buildTmuxExactEnvReadCommand('GIT_CONFIG_VALUE_0', outFile);
        expect(cmd).toBeDefined();
        const run = spawnSync('tmux', ['-L', sock, 'run-shell', cmd!], {
          env: tmuxEnv(),
          encoding: 'utf-8',
          timeout: 5_000,
        });
        expect(run.status, run.stderr).toBe(0);

        expect(existsSync(marker)).toBe(false);
        expect(existsSync(outFile)).toBe(true);
        const stat = lstatSync(outFile);
        expect(stat.isFile()).toBe(true);
        expect(stat.mode & 0o777).toBe(0o600);

        const raw = readRegularFileNoFollow(outFile);
        expect(raw).toBeDefined();
        expect(Buffer.from(raw!.trim(), 'base64').toString('utf-8')).toBe(secretValue);

        // Noclobber (`set -C`) refuses to overwrite an existing target or symlink.
        const secondRun = spawnSync('tmux', ['-L', sock, 'run-shell', cmd!], {
          env: tmuxEnv(),
          encoding: 'utf-8',
          timeout: 5_000,
        });
        expect(secondRun.status).not.toBe(0);
      } finally {
        spawnSync('tmux', ['-L', sock, 'kill-server'], { env: tmuxEnv(), timeout: 5_000 });
        rmSync(base, { recursive: true, force: true });
      }
    },
    30_000,
  );
});

describe('readRegularFileNoFollow()', () => {
  it('reads an owned regular file and refuses symlinks, directories, FIFOs, and missing paths', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bmx-nofollow-'));
    try {
      const secret = join(dir, 'secret.txt');
      writeFileSync(secret, 'top-secret-credential', { mode: 0o600 });
      expect(readRegularFileNoFollow(secret)).toBe('top-secret-credential');

      const linkToSecret = join(dir, 'link.txt');
      symlinkSync(secret, linkToSecret);
      expect(readRegularFileNoFollow(linkToSecret)).toBeUndefined();

      const danglingLink = join(dir, 'dangling.txt');
      symlinkSync(join(dir, 'does-not-exist'), danglingLink);
      expect(readRegularFileNoFollow(danglingLink)).toBeUndefined();

      const subDir = join(dir, 'subdir');
      mkdirSync(subDir);
      expect(readRegularFileNoFollow(subDir)).toBeUndefined();

      expect(readRegularFileNoFollow(join(dir, 'missing.txt'))).toBeUndefined();

      const fifoPath = join(dir, 'named-pipe');
      const mkfifo = spawnSync('mkfifo', [fifoPath], { stdio: 'ignore' });
      if (mkfifo.status === 0) {
        expect(readRegularFileNoFollow(fifoPath)).toBeUndefined();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('scrubTmuxServerGlobalEnv() security invariants', () => {
  it.skipIf(!tmuxAvailable)(
    'uses a 0700 private temp dir with 0600 random hex files, blocks TMPDIR #(cmd) injection, and leaves zero residue',
    () => {
      const base = realpathSync(mkdtempSync(join(tmpdir(), 'bmx-scrub-sec-')));
      const marker = join(base, 'pwned-by-tmpdir');
      const trickyTmpdir = join(base, 'tmp#(touch $BMX_PWN_MARKER)#{version}');
      mkdirSync(trickyTmpdir, { mode: 0o700 });

      const probeBin = join(base, 'bin');
      mkdirSync(probeBin, { mode: 0o700 });
      const observeLog = join(base, 'observed.json');
      const realBase64 = execFileSync('/bin/sh', ['-c', 'command -v base64'], { encoding: 'utf-8' }).trim();
      const wrapperPath = join(probeBin, 'base64');
      writeFileSync(wrapperPath, [
        '#!/bin/sh',
        `"${process.execPath}" -e '`,
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        'const root = process.env.BMX_OBS_ROOT;',
        'const logPath = process.env.BMX_OBS_LOG;',
        'const dirs = fs.readdirSync(root).filter(n => n.startsWith("bmx-tmux-env-"));',
        'const records = dirs.map(d => {',
        '  const full = path.join(root, d);',
        '  const st = fs.lstatSync(full);',
        '  const files = fs.readdirSync(full).map(f => ({ name: f, mode: fs.lstatSync(path.join(full, f)).mode & 0o777 }));',
        '  return { dir: d, mode: st.mode & 0o777, files };',
        '});',
        'fs.writeFileSync(logPath, JSON.stringify(records));',
        "'",
        `exec "${realBase64}" "$@"`,
      ].join('\n'), { mode: 0o700 });

      const sock = `bmx-scrub-sec-${process.pid}-${Date.now()}`;
      const traeHooks = '/Users/test/.trae/cli/hooks/commit-attribution/v10/profile-a';
      const credentialHelper = '!f() {\n  echo username=alice\n  echo password=s3cret-value\n}; f';
      const seededEnv: NodeJS.ProcessEnv = {
        ...tmuxEnv(),
        PATH: `${probeBin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
        BMX_PWN_MARKER: marker,
        BMX_OBS_ROOT: trickyTmpdir,
        BMX_OBS_LOG: observeLog,
        GIT_CONFIG_COUNT: '2',
        GIT_CONFIG_KEY_0: 'core.hooksPath',
        GIT_CONFIG_VALUE_0: traeHooks,
        GIT_CONFIG_KEY_1: 'credential.helper',
        GIT_CONFIG_VALUE_1: credentialHelper,
      };
      try {
        const boot = spawnSync('tmux', ['-L', sock, 'new-session', '-d', '-s', 'holder', '--', '/bin/sh', '-c', 'sleep 30'], {
          env: seededEnv,
          encoding: 'utf-8',
          timeout: 10_000,
        });
        expect(boot.status, boot.stderr).toBe(0);

        const scrub = withEnv({ TMPDIR: trickyTmpdir }, () => scrubTmuxServerGlobalEnv(sock));
        expect(scrub.serverFound).toBe(true);
        expect(scrub.failed).toEqual([]);
        expect(scrub.updated).toContain('GIT_CONFIG_COUNT');
        expect(scrub.updated).toContain('GIT_CONFIG_VALUE_0');

        // Format injection in TMPDIR must never execute.
        expect(existsSync(marker)).toBe(false);

        // Observed temp directory during run-shell must be private 0700 with 24-char random hex 0600 files.
        const observed = JSON.parse(readFileSync(observeLog, 'utf-8')) as Array<{
          dir: string;
          mode: number;
          files: Array<{ name: string; mode: number }>;
        }>;
        expect(observed.length).toBe(1);
        expect(observed[0]!.mode).toBe(0o700);
        expect(observed[0]!.files.length).toBe(1);
        expect(observed[0]!.files[0]!.name).toMatch(/^[0-9a-f]{24}$/);
        expect(observed[0]!.files[0]!.mode).toBe(0o600);

        // Entire temp directory must be removed in finally — zero residue.
        expect(readdirSync(trickyTmpdir)).toEqual([]);
      } finally {
        spawnSync('tmux', ['-L', sock, 'kill-server'], { env: tmuxEnv(), timeout: 5_000 });
        rmSync(base, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it.skipIf(!tmuxAvailable)(
    'destroys the temp directory even when run-shell times out so late writes leave zero credential files',
    () => {
      const base = realpathSync(mkdtempSync(join(tmpdir(), 'bmx-scrub-timeout-')));
      const slowTmpdir = join(base, 'tmp');
      mkdirSync(slowTmpdir, { mode: 0o700 });
      const slowBin = join(base, 'bin');
      mkdirSync(slowBin, { mode: 0o700 });
      const realBase64 = execFileSync('/bin/sh', ['-c', 'command -v base64'], { encoding: 'utf-8' }).trim();
      writeFileSync(join(slowBin, 'base64'), [
        '#!/bin/sh',
        'sleep 2.4',
        `exec "${realBase64}" "$@"`,
      ].join('\n'), { mode: 0o700 });

      const sock = `bmx-scrub-timeout-${process.pid}-${Date.now()}`;
      const traeHooks = '/Users/test/.trae/cli/hooks/commit-attribution/v10/profile-a';
      const seededEnv: NodeJS.ProcessEnv = {
        ...tmuxEnv(),
        PATH: `${slowBin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'core.hooksPath',
        GIT_CONFIG_VALUE_0: traeHooks,
      };
      try {
        const boot = spawnSync('tmux', ['-L', sock, 'new-session', '-d', '-s', 'holder', '--', '/bin/sh', '-c', 'sleep 30'], {
          env: seededEnv,
          encoding: 'utf-8',
          timeout: 10_000,
        });
        expect(boot.status, boot.stderr).toBe(0);

        const scrub = withEnv({ TMPDIR: slowTmpdir }, () => scrubTmuxServerGlobalEnv(sock));
        expect(scrub.serverFound).toBe(true);
        expect(scrub.failed).toEqual(expect.arrayContaining(['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0']));
        expect(readdirSync(slowTmpdir)).toEqual([]);

        // Wait briefly past the delayed base64 invocation to confirm no late file appears.
        spawnSync('sleep', ['0.8']);
        expect(readdirSync(slowTmpdir)).toEqual([]);
      } finally {
        spawnSync('tmux', ['-L', sock, 'kill-server'], { env: tmuxEnv(), timeout: 5_000 });
        rmSync(base, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it.skipIf(!tmuxAvailable)(
    'fails closed and leaves zero temp directory residue when TMPDIR contains a single quote',
    () => {
      const base = realpathSync(mkdtempSync(join(tmpdir(), 'bmx-scrub-quote-')));
      const quoteTmpdir = join(base, "dir'quote");
      mkdirSync(quoteTmpdir, { mode: 0o700 });

      const sock = `bmx-scrub-quote-${process.pid}-${Date.now()}`;
      const traeHooks = '/Users/test/.trae/cli/hooks/commit-attribution/v10/profile-a';
      const seededEnv: NodeJS.ProcessEnv = {
        ...tmuxEnv(),
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'core.hooksPath',
        GIT_CONFIG_VALUE_0: traeHooks,
      };
      try {
        const boot = spawnSync('tmux', ['-L', sock, 'new-session', '-d', '-s', 'holder', '--', '/bin/sh', '-c', 'sleep 30'], {
          env: seededEnv,
          encoding: 'utf-8',
          timeout: 10_000,
        });
        expect(boot.status, boot.stderr).toBe(0);

        const scrub = withEnv({ TMPDIR: quoteTmpdir }, () => scrubTmuxServerGlobalEnv(sock));
        expect(scrub.serverFound).toBe(true);
        expect(scrub.failed).toEqual(expect.arrayContaining(['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0']));
        expect(readdirSync(quoteTmpdir)).toEqual([]);
      } finally {
        spawnSync('tmux', ['-L', sock, 'kill-server'], { env: tmuxEnv(), timeout: 5_000 });
        rmSync(base, { recursive: true, force: true });
      }
    },
    30_000,
  );
});

function shortSocketTmpRoot(): string {
  // Unix domain socket sun_path is capped at 104 bytes on macOS (108 on Linux).
  // Use /tmp when ambient $TMPDIR is long (e.g. session-scoped cache dirs).
  const ambient = tmpdir();
  return ambient.length > 40 && existsSync('/tmp') ? '/tmp' : ambient;
}

describe.skipIf(!hasPosixUid)('cleanupTmuxProbeSocket() security invariants', () => {
  it('removes a legitimate owned probe Unix socket and refuses non-sockets, symlinks, and traversal names', async () => {
    const root = realpathSync(mkdtempSync(join(shortSocketTmpRoot(), 'bmx-pc-')));
    const uid = process.getuid!();
    const socketDir = join(root, `tmux-${uid}`);
    mkdirSync(socketDir, { mode: 0o700 });
    const env: NodeJS.ProcessEnv = { TMUX_TMPDIR: root };

    const servers: Server[] = [];
    try {
      // 1. Legitimate owned Unix socket with a valid probe name is removed.
      const validSockName = 'bmx-probe-12345-0123456789abcdef';
      const validSockPath = join(socketDir, validSockName);
      const validServer = await listenUnixSocket(validSockPath);
      servers.push(validServer);
      expect(cleanupTmuxProbeSocket(validSockName, env)).toBe(true);
      expect(existsSync(validSockPath)).toBe(false);

      // 2. Path traversal and non-probe names are refused even if target is a real socket.
      const outsideSock = join(root, 'victim-socket');
      servers.push(await listenUnixSocket(outsideSock));
      const defaultSock = join(socketDir, 'default');
      servers.push(await listenUnixSocket(defaultSock));
      for (const badName of [
        '../victim-socket',
        'bmx-probe-1/../victim-socket',
        'bmx-probe-1/sub',
        'bmx-probe-1\\sub',
        'bmx-probe-1.ext',
        'default',
        '',
      ]) {
        expect(cleanupTmuxProbeSocket(badName, env), badName).toBe(false);
      }
      expect(existsSync(outsideSock)).toBe(true);
      expect(existsSync(defaultSock)).toBe(true);

      // 3. Regular file masquerading under a valid probe name must NOT be unlinked.
      const fakeRegular = join(socketDir, 'bmx-probe-12345-regularfile');
      writeFileSync(fakeRegular, 'do-not-delete');
      expect(cleanupTmuxProbeSocket('bmx-probe-12345-regularfile', env)).toBe(false);
      expect(existsSync(fakeRegular)).toBe(true);

      // 4. Symlink pointing to a regular file or even to a real Unix socket must NOT be unlinked.
      const linkToFile = join(socketDir, 'bmx-probe-12345-linkfile');
      symlinkSync(fakeRegular, linkToFile);
      expect(cleanupTmuxProbeSocket('bmx-probe-12345-linkfile', env)).toBe(false);
      expect(lstatSync(linkToFile).isSymbolicLink()).toBe(true);
      expect(existsSync(fakeRegular)).toBe(true);

      const linkToSocket = join(socketDir, 'bmx-probe-12345-linksock');
      symlinkSync(outsideSock, linkToSocket);
      expect(cleanupTmuxProbeSocket('bmx-probe-12345-linksock', env)).toBe(false);
      expect(lstatSync(linkToSocket).isSymbolicLink()).toBe(true);
      expect(existsSync(outsideSock)).toBe(true);

      // 5. Subdirectory masquerading under a valid probe name must NOT be unlinked.
      const subDir = join(socketDir, 'bmx-probe-12345-subdir');
      mkdirSync(subDir);
      expect(cleanupTmuxProbeSocket('bmx-probe-12345-subdir', env)).toBe(false);
      expect(existsSync(subDir)).toBe(true);

      // 6. World-writable tmux-<uid> directory must be refused.
      const wwSockPath = join(socketDir, 'bmx-probe-12345-worldwritable');
      servers.push(await listenUnixSocket(wwSockPath));
      chmodSync(socketDir, 0o777);
      expect(cleanupTmuxProbeSocket('bmx-probe-12345-worldwritable', env)).toBe(false);
      expect(existsSync(wwSockPath)).toBe(true);
      chmodSync(socketDir, 0o700);
      expect(cleanupTmuxProbeSocket('bmx-probe-12345-worldwritable', env)).toBe(true);
      expect(existsSync(wwSockPath)).toBe(false);
    } finally {
      for (const s of servers) await closeServer(s);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses to follow a symlinked tmux-<uid> directory', async () => {
    const root = realpathSync(mkdtempSync(join(shortSocketTmpRoot(), 'bmx-pd-')));
    const realTargetDir = join(root, 'target-dir');
    mkdirSync(realTargetDir, { mode: 0o700 });
    const uid = process.getuid!();
    const fakeSocketDir = join(root, `tmux-${uid}`);
    symlinkSync(realTargetDir, fakeSocketDir);

    const targetSockName = 'bmx-probe-999-deadbeef';
    const targetSockPath = join(realTargetDir, targetSockName);
    const server = await listenUnixSocket(targetSockPath);
    try {
      expect(cleanupTmuxProbeSocket(targetSockName, { TMUX_TMPDIR: root })).toBe(false);
      expect(existsSync(targetSockPath)).toBe(true);
    } finally {
      await closeServer(server);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(!tmuxAvailable)(
    'probeTmuxFunctional() cleans up all random disposable probe sockets across consecutive calls',
    () => {
      const probeTmpdir = realpathSync(mkdtempSync(join(shortSocketTmpRoot(), 'bmx-pm-')));
      try {
        const results = withEnv({ TMUX_TMPDIR: probeTmpdir }, () => [
          probeTmuxFunctional(),
          probeTmuxFunctional(),
        ]);
        for (const res of results) {
          expect(res.ok, res.ok ? '' : res.reason).toBe(true);
        }
        const socketDir = join(probeTmpdir, `tmux-${process.getuid!()}`);
        if (existsSync(socketDir)) {
          const remaining = readdirSync(socketDir).filter(name => name.startsWith('bmx-probe-'));
          expect(remaining).toEqual([]);
        }
      } finally {
        rmSync(probeTmpdir, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
