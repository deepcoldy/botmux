/**
 * End-to-end pin for the strict relative-$TMUX_TMPDIR control plane.
 *
 * A relative $TMUX_TMPDIR resolves per-cwd. The launch cwd (sandbox cold
 * start) that creates the tmux server differs from the worker cwd every later
 * ambient control command runs in — so creation, control and teardown must
 * not each resolve their own root. Real tmux + real TmuxPipeBackend, two
 * private roots, never touching /tmp:
 *
 *   worker cwd W with W/rel, launch cwd O with O/rel, TMUX_TMPDIR=rel
 *     → the server must be created at O/rel (the launch side),
 *     → control commands (options/resize/write) must address that server,
 *     → destroySession() must kill exactly that server.
 */
import { describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TmuxBackend } from '../src/adapters/backend/tmux-backend.js';
import { TmuxPipeBackend } from '../src/adapters/backend/tmux-pipe-backend.js';

const posix = process.platform !== 'win32';
let tmuxOnPath: string | undefined;
try { tmuxOnPath = execFileSync('which', ['tmux'], { encoding: 'utf8', timeout: 3000 }).trim(); } catch { /* optional */ }
const usable = posix && !!tmuxOnPath;
const uid = typeof process.getuid === 'function' ? process.getuid() : 0;

describe.skipIf(!usable)('strict relative TMUX_TMPDIR: the control plane follows the launch cwd', () => {
  it('parks diagnostic content on the launch server and preserves a same-named session on the worker server', () => {
    const work = mkdtempSync('/tmp/tmux-diag-rel-');
    const workerCwd = join(work, 'worker');
    const launchCwd = join(work, 'launch');
    const socket = 'diag';
    const session = 'bmx-diagnostic';
    const previousCwd = process.cwd();
    const savedEnv = { TMUX_TMPDIR: process.env.TMUX_TMPDIR, SHELL: process.env.SHELL, HOME: process.env.HOME };
    const ctl = (cwd: string, args: string[]) => execFileSync(tmuxOnPath!, ['-L', socket, ...args], {
      cwd, env: { ...process.env, TMUX_TMPDIR: join(cwd, 'rel'), HOME: cwd, SHELL: '/bin/sh' },
      encoding: 'utf8', timeout: 5_000,
    }).trim();
    try {
      for (const cwd of [workerCwd, launchCwd]) {
        mkdirSync(join(cwd, 'rel'), { recursive: true });
        ctl(cwd, ['-f', '/dev/null', 'new-session', '-d', '-s', 'keeper', 'sleep 60']);
        ctl(cwd, ['new-session', '-d', '-s', session, 'sleep 60']);
        ctl(cwd, ['set-option', '-t', session, 'mouse', 'off']);
      }
      const paneId = (cwd: string) => ctl(cwd, ['display-message', '-p', '-t', session, '#{pane_id}']);
      const savedWorkerPane = paneId(workerCwd);
      const savedLaunchPane = paneId(launchCwd);
      process.chdir(workerCwd);
      process.env.TMUX_TMPDIR = 'rel';
      process.env.HOME = launchCwd;
      process.env.SHELL = '/bin/sh';
      const contentPath = join(launchCwd, 'startup-diagnostic');
      writeFileSync(contentPath, 'startup diagnostic fixture\n');
      expect(TmuxBackend.parkDiagnosticSession(session, { cwd: launchCwd, contentPath, cols: 80, rows: 24, socketName: socket })).toBe(true);
      expect(paneId(workerCwd)).toBe(savedWorkerPane);
      expect(paneId(launchCwd)).not.toBe(savedLaunchPane);
      expect(ctl(launchCwd, ['show-options', '-qv', '-t', session, 'mouse'])).toBe('on');
      expect(ctl(workerCwd, ['show-options', '-qv', '-t', session, 'mouse'])).toBe('off');
    } finally {
      process.chdir(previousCwd);
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      for (const cwd of [workerCwd, launchCwd]) {
        spawnSync(tmuxOnPath!, ['-L', socket, 'kill-server'], { cwd, env: { ...process.env, TMUX_TMPDIR: join(cwd, 'rel') }, timeout: 5_000 });
      }
      rmSync(work, { recursive: true, force: true });
    }
  }, 30_000);

  it('keeps symlinked launch cwd and parent traversal on the physical launch server', () => {
    const work = mkdtempSync('/tmp/tmux-diag-symlink-');
    const workerCwd = join(work, 'real', 'launch');
    const launchAlias = join(work, 'alias-launch');
    const wrongRoot = join(work, 'rel');
    const launchRoot = join(work, 'real', 'rel');
    const socket = 'diag-symlink';
    const session = 'bmx-diagnostic';
    const previousCwd = process.cwd();
    const savedEnv = { TMUX_TMPDIR: process.env.TMUX_TMPDIR, SHELL: process.env.SHELL, HOME: process.env.HOME };
    const ctl = (root: string, args: string[]) => execFileSync(tmuxOnPath!, ['-L', socket, ...args], {
      cwd: workerCwd, env: { ...process.env, TMUX_TMPDIR: root, HOME: workerCwd, SHELL: '/bin/sh' },
      encoding: 'utf8', timeout: 5_000,
    }).trim();
    try {
      mkdirSync(workerCwd, { recursive: true });
      mkdirSync(wrongRoot, { recursive: true });
      mkdirSync(launchRoot, { recursive: true });
      symlinkSync(realpathSync(workerCwd), launchAlias, 'dir');
      for (const root of [wrongRoot, launchRoot]) {
        ctl(root, ['-f', '/dev/null', 'new-session', '-d', '-s', 'keeper', 'sleep 60']);
        ctl(root, ['new-session', '-d', '-s', session, 'sleep 60']);
        ctl(root, ['set-option', '-t', session, 'mouse', 'off']);
      }
      const paneId = (root: string) => ctl(root, ['display-message', '-p', '-t', session, '#{pane_id}']);
      const savedWrongPane = paneId(wrongRoot);
      const savedLaunchPane = paneId(launchRoot);
      process.chdir(workerCwd);
      process.env.TMUX_TMPDIR = '../rel';
      process.env.HOME = workerCwd;
      process.env.SHELL = '/bin/sh';
      const contentPath = join(workerCwd, 'startup-diagnostic');
      writeFileSync(contentPath, 'startup diagnostic fixture\n');

      // A lexical alias/../rel resolves to wrongRoot. After the kernel chdirs
      // to alias, tmux instead resolves ../rel from realpath(alias) and lands
      // on launchRoot. Every diagnostic control command must follow the latter.
      expect(TmuxBackend.parkDiagnosticSession(session, { cwd: launchAlias, contentPath, cols: 80, rows: 24, socketName: socket })).toBe(true);
      expect(paneId(wrongRoot)).toBe(savedWrongPane);
      expect(paneId(launchRoot)).not.toBe(savedLaunchPane);
      expect(ctl(launchRoot, ['show-options', '-qv', '-t', session, 'mouse'])).toBe('on');
      expect(ctl(wrongRoot, ['show-options', '-qv', '-t', session, 'mouse'])).toBe('off');
    } finally {
      process.chdir(previousCwd);
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      for (const root of [wrongRoot, launchRoot]) {
        spawnSync(tmuxOnPath!, ['-L', socket, 'kill-server'], { cwd: workerCwd, env: { ...process.env, TMUX_TMPDIR: root }, timeout: 5_000 });
      }
      rmSync(work, { recursive: true, force: true });
    }
  }, 30_000);

  it('create, control and destroy all address the server created at the launch side', async () => {
    // Short /tmp-based roots: unix socket paths cap at ~107 chars, and a
    // session-scoped tmpdir on this host realpaths to a much longer prefix.
    const work = mkdtempSync('/tmp/tmux-strict-rel-');
    mkdirSync(join(work, 'W', 'rel'), { recursive: true });
    mkdirSync(join(work, 'O', 'rel'), { recursive: true });
    const workerCwd = realpathSync(join(work, 'W'));
    const launchCwd = realpathSync(join(work, 'O'));
    const launchRoot = realpathSync(join(launchCwd, 'rel'));
    const workerRoot = realpathSync(join(workerCwd, 'rel'));
    const socket = `bmxrel${process.pid}`;
    const name = `bmx-strictrel-${process.pid}`;
    const savedCwd = process.cwd();
    const savedTmpdir = process.env.TMUX_TMPDIR;

    // The worker process sits in W; only the LAUNCH cwd has the sandbox view.
    process.chdir(workerCwd);
    process.env.TMUX_TMPDIR = 'rel';
    const backend = new TmuxPipeBackend(name, { createSession: true, ownsSession: true, socketName: socket });
    try {
      backend.spawn('/bin/sh', ['-c', 'sleep 30'], {
        cwd: launchCwd, cols: 80, rows: 24,
        env: { PATH: process.env.PATH!, HOME: launchCwd, SHELL: '/bin/sh' },
        strictEnv: true,
      });

      // Creation landed on the LAUNCH side root, and only there.
      expect(existsSync(join(launchRoot, `tmux-${uid}`, socket))).toBe(true);
      expect(existsSync(join(workerRoot, `tmux-${uid}`, socket))).toBe(false);

      // Ambient control commands (no cwd of their own) must address that
      // same server: resize and write both exec tmux through tmuxEnv().
      backend.resize(120, 40);
      expect(backend.write('echo ping\r')).not.toBe(false);
      // capture is an ambient control command too: it must reach the SAME
      // server. A control plane that still resolves `rel` at the worker cwd
      // finds no server there, so the capture REJECTS instead of resolving.
      await expect(backend.captureViewportAsync()).resolves.toBeTypeOf('string');
      // The server the control plane talks to is the launch-side one: the
      // reported socket path proves WHICH server answered.
      const probeAlive = spawnSync(tmuxOnPath!, ['-L', socket, 'display-message', '-p', '#{socket_path}'], {
        encoding: 'utf8', timeout: 5_000,
        env: { ...process.env, TMUX_TMPDIR: launchRoot },
      });
      expect(probeAlive.status).toBe(0);
      expect(String(probeAlive.stdout).trim()).toBe(join(launchRoot, `tmux-${uid}`, socket));

      // destroySession() is a deliberate teardown (kill() does not fire the
      // observed-exit callbacks), so effectiveness is asserted against the
      // server itself: the destroy must hit the server that was CREATED. A
      // pre-fix control plane resolves `rel` at the worker cwd and leaves
      // this server running. tmux keeps the socket FILE after the last
      // kill-session (measured), so "no server running" — naming the
      // launch-side path — is the authoritative death certificate.
      backend.destroySession();
      const probeGone = spawnSync(tmuxOnPath!, ['-L', socket, 'display-message', '-p', '#{pid}'], {
        encoding: 'utf8', timeout: 5_000,
        env: { ...process.env, TMUX_TMPDIR: launchRoot },
      });
      expect(probeGone.status).not.toBe(0);
      expect(String(probeGone.stderr)).toContain('no server running');
      expect(String(probeGone.stderr)).toContain(join(launchRoot, `tmux-${uid}`, socket));
    } finally {
      process.chdir(savedCwd);
      if (savedTmpdir === undefined) delete process.env.TMUX_TMPDIR;
      else process.env.TMUX_TMPDIR = savedTmpdir;
      // Belt and braces for the pre-fix (red) run: kill any server this test
      // left on either private root before removing the directories.
      for (const root of [launchRoot, workerRoot]) {
        spawnSync(tmuxOnPath!, ['-L', socket, 'kill-server'], {
          encoding: 'utf8', timeout: 5_000, env: { ...process.env, TMUX_TMPDIR: root },
        });
      }
      rmSync(work, { recursive: true, force: true });
    }
  }, 60_000);
});
