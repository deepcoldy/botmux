import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  pinSessionMcpGatewaySocketRoot,
  removeSessionMcpGatewayDir,
  sessionMcpGatewaySocketDir,
  sweepOrphanSessionMcpGatewayDirs,
} from '../src/core/plugins/mcp/socket-dir.js';
import { readMcpGatewayLaunchRecord, writeMcpGatewayLaunchRecord } from '../src/core/plugins/mcp/launch-record.js';
import { findLiveProcessReferences } from '../src/utils/dir-process-probe.js';

// Short root: g.sock must stay under the AF_UNIX path limit. Pinned once for
// this file, exactly like the worker pins its inherited tmpdir().
const socketRoot = mkdtempSync(join(existsSync('/tmp') ? '/tmp' : tmpdir(), 'bmcp-sweep-'));
pinSessionMcpGatewaySocketRoot(socketRoot);
const uid = process.getuid?.() ?? 0;
const servers: Server[] = [];
const dirs: string[] = [];
const children: ChildProcess[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.kill('SIGKILL');
      await exited;
    }
  }
  await Promise.all(servers.splice(0).map(server => new Promise(resolve => server.close(resolve))));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
afterAll(() => rmSync(socketRoot, { recursive: true, force: true }));

function dataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'bmcp-sweep-data-'));
  dirs.push(dir);
  return dir;
}

function gatewayDir(sessionId: string, data: string, ageMs = 10 * 60_000): string {
  const dir = sessionMcpGatewaySocketDir(sessionId, data);
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, 'auth'), 'token\n', { mode: 0o600 });
  const at = new Date(Date.now() - ageMs);
  utimesSync(dir, at, at);
  dirs.push(dir);
  return dir;
}

async function listen(socketPath: string): Promise<void> {
  const server = createServer();
  servers.push(server);
  await new Promise<void>(resolve => server.listen(socketPath, resolve));
}

const noLive = async () => new Set<string>();

describe.skipIf(process.getuid === undefined)('closed session Gateway directory (#1937)', () => {
  it('removes the whole directory and the launch record', () => {
    const data = dataDir();
    const dir = gatewayDir('closed', data);
    writeMcpGatewayLaunchRecord(data, 'closed', join(dir, 'g.sock'));

    removeSessionMcpGatewayDir('closed', data);

    expect(existsSync(dir)).toBe(false);
    expect(readMcpGatewayLaunchRecord(data, 'closed')).toBeNull();
  });

  it('honours a recorded root only for the session’s own directory name', () => {
    const data = dataDir();
    const otherRoot = mkdtempSync(join(socketRoot, 'r'));
    const recordedDir = join(otherRoot, basename(sessionMcpGatewaySocketDir('s1', data)));
    mkdirSync(recordedDir);
    const foreignDir = join(otherRoot, `bmcp-${uid}-0123456789abcdef`);
    mkdirSync(foreignDir);

    writeMcpGatewayLaunchRecord(data, 's2', join(foreignDir, 'g.sock'));
    removeSessionMcpGatewayDir('s2', data);
    expect(existsSync(foreignDir)).toBe(true);

    writeMcpGatewayLaunchRecord(data, 's1', join(recordedDir, 'g.sock'));
    removeSessionMcpGatewayDir('s1', data);
    expect(existsSync(recordedDir)).toBe(false);
  });

  it('does not follow a symlink planted at the directory path', () => {
    const data = dataDir();
    const target = mkdtempSync(join(socketRoot, 't'));
    writeFileSync(join(target, 'keep'), 'x');
    const link = sessionMcpGatewaySocketDir('linked', data);
    symlinkSync(target, link);
    dirs.push(link);

    removeSessionMcpGatewayDir('linked', data);

    expect(existsSync(join(target, 'keep'))).toBe(true);
  });
});

describe.skipIf(process.getuid === undefined)('orphan Gateway directory sweep (#1937)', () => {
  it('removes unused directories of any data dir and keeps active sessions’ ones', async () => {
    const mine = dataDir();
    const other = dataDir();
    const active = gatewayDir('suspended', mine);
    const closed = gatewayDir('closed', mine);
    const foreign = gatewayDir('test-run', other);

    const removed = await sweepOrphanSessionMcpGatewayDirs(mine, new Set(['suspended']), { liveReferences: noLive });

    expect(removed.sort()).toEqual([closed, foreign].sort());
    expect(existsSync(active)).toBe(true);
  });

  it('keeps a directory whose socket still accepts connections', async () => {
    const data = dataDir();
    const served = gatewayDir('served', data);
    await listen(join(served, 'g.sock'));
    const stale = gatewayDir('stale', data);
    const staleServer = createServer();
    await new Promise<void>(resolve => staleServer.listen(join(stale, 'g.sock'), resolve));
    await new Promise(resolve => staleServer.close(resolve));
    writeFileSync(join(stale, 'g.sock'), '');
    for (const dir of [served, stale]) utimesSync(dir, new Date(0), new Date(0));

    const removed = await sweepOrphanSessionMcpGatewayDirs(data, new Set(), { liveReferences: noLive });

    expect(removed).toEqual([stale]);
    expect(existsSync(served)).toBe(true);
  });

  it('keeps a directory a live process references (a sandboxed pane binds it by inode)', async () => {
    const data = dataDir();
    const bound = gatewayDir('bound', data);
    const probe = vi.fn(async (names: readonly string[]) => new Set(names.filter(name => name === basename(bound))));

    const removed = await sweepOrphanSessionMcpGatewayDirs(data, new Set(), { liveReferences: probe });

    expect(removed).toEqual([]);
    expect(existsSync(bound)).toBe(true);
  });

  it('passes full resolved/real paths so Linux /proc/<pid>/fd symlinks match without argv/environ mentions (#5058)', async () => {
    const data = dataDir();
    const realRoot = mkdtempSync(join(socketRoot, 'real-'));
    const linkRoot = join(socketRoot, `link-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
    symlinkSync(realRoot, linkRoot);
    dirs.push(realRoot, linkRoot);

    const makeDir = (hash: string): string => {
      const dir = join(realRoot, `bmcp-${uid}-${hash}`);
      mkdirSync(dir, { mode: 0o700 });
      writeFileSync(join(dir, 'auth'), 'token\n', { mode: 0o600 });
      utimesSync(dir, new Date(0), new Date(0));
      return dir;
    };
    const heldReal = makeDir('0123456789abcdef');
    const unusedReal = makeDir('fedcba9876543210');

    // Fake /proc entry whose cmdline, environ, and cwd never mention the
    // Gateway directory at all — ONLY an open fd symlink targets it.
    const procRoot = mkdtempSync(join(tmpdir(), 'bmcp-fake-proc-'));
    dirs.push(procRoot);
    const pidDir = join(procRoot, '202');
    mkdirSync(join(pidDir, 'fd'), { recursive: true });
    writeFileSync(join(pidDir, 'cmdline'), 'node\0relay.js\0');
    writeFileSync(join(pidDir, 'environ'), 'PATH=/usr/bin\0');
    symlinkSync('/tmp', join(pidDir, 'cwd'));
    symlinkSync(join(realpathSync(heldReal), 'g.sock'), join(pidDir, 'fd', '7'));

    const removed = await sweepOrphanSessionMcpGatewayDirs(data, new Set(), {
      root: linkRoot,
      liveReferences: needles => findLiveProcessReferences(needles, { platform: 'linux', procRoot }),
    });

    expect(removed).toEqual([join(linkRoot, basename(unusedReal))]);
    expect(existsSync(heldReal)).toBe(true);
    expect(existsSync(unusedReal)).toBe(false);
  });

  (process.platform === 'linux' ? it : it.skip)(
    'keeps a Gateway directory held only by a real Linux process open fd (#5058)',
    async () => {
      const data = dataDir();
      const held = gatewayDir('fd-held', data);
      const unused = gatewayDir('fd-unused', data);

      const authFd = openSync(join(held, 'auth'), 'r');
      const child = spawn('sh', ['-c', `printf 'fd-ready\\n'; exec sleep 30`], {
        cwd: tmpdir(),
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
        stdio: ['ignore', 'pipe', 'ignore', authFd],
      });
      closeSync(authFd);
      children.push(child);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('fd holder did not become ready within 5s')), 5_000);
        let output = '';
        child.stdout?.on('data', (chunk: Buffer | string) => {
          output += String(chunk);
          if (output.includes('fd-ready')) {
            clearTimeout(timer);
            child.stdout?.destroy();
            resolve();
          }
        });
        child.once('error', error => { clearTimeout(timer); reject(error); });
      });

      // Confirm argv/environ do not mention the Gateway dir at all: the match
      // must come exclusively from the inherited /proc/<pid>/fd/3 symlink.
      expect(readFileSync(`/proc/${child.pid}/cmdline`, 'utf8')).not.toContain(basename(held));
      expect(readFileSync(`/proc/${child.pid}/environ`, 'utf8')).not.toContain(basename(held));

      const procRoot = mkdtempSync(join(tmpdir(), 'bmcp-real-proc-'));
      dirs.push(procRoot);
      symlinkSync(`/proc/${child.pid}`, join(procRoot, String(child.pid)));

      const removed = await sweepOrphanSessionMcpGatewayDirs(data, new Set(), {
        liveReferences: needles => findLiveProcessReferences(needles, { procRoot }),
      });

      expect(removed).toEqual([unused]);
      expect(existsSync(held)).toBe(true);
      expect(existsSync(unused)).toBe(false);
    },
  );

  it('keeps a directory a host re-served after the liveness probe ran', async () => {
    const data = dataDir();
    const dir = gatewayDir('restarted', data);
    const probe = async () => { writeFileSync(join(dir, 'auth'), 'rotated\n'); utimesSync(dir, new Date(), new Date()); return new Set<string>(); };

    const removed = await sweepOrphanSessionMcpGatewayDirs(data, new Set(), { liveReferences: probe });

    expect(removed).toEqual([]);
    expect(existsSync(dir)).toBe(true);
  });

  it('keeps a directory a host bound after the batch probe, even with an old mtime', async () => {
    const data = dataDir();
    const dir = gatewayDir('rebound', data);
    // The resumed worker re-serves the deterministic path while the sweep is
    // between its batch probe and the removal (mtime forced old on purpose).
    const probe = async () => {
      await listen(join(dir, 'g.sock'));
      utimesSync(dir, new Date(0), new Date(0));
      return new Set<string>();
    };

    const removed = await sweepOrphanSessionMcpGatewayDirs(data, new Set(), { liveReferences: probe });

    expect(removed).toEqual([]);
    expect(existsSync(join(dir, 'g.sock'))).toBe(true);
  });

  it('removes nothing while no process can be seen', async () => {
    const data = dataDir();
    const dir = gatewayDir('unknown', data);

    const removed = await sweepOrphanSessionMcpGatewayDirs(data, new Set(), { liveReferences: async () => null });

    expect(removed).toEqual([]);
    expect(existsSync(dir)).toBe(true);
  });

  it('keeps fresh directories and never touches other names or other users', async () => {
    const data = dataDir();
    const fresh = gatewayDir('fresh', data, 0);
    const otherUser = join(socketRoot, `bmcp-${uid + 1}-0123456789abcdef`);
    const unrelated = join(socketRoot, 'bmcp-notes');
    for (const dir of [otherUser, unrelated]) {
      mkdirSync(dir);
      utimesSync(dir, new Date(0), new Date(0));
      dirs.push(dir);
    }

    const removed = await sweepOrphanSessionMcpGatewayDirs(data, new Set(), { liveReferences: noLive });

    expect(removed).toEqual([]);
    for (const dir of [fresh, otherUser, unrelated]) expect(existsSync(dir)).toBe(true);
  });
});
