import { describe, expect, it } from 'vitest';

import { linuxListeningServerPids, type LinuxCensusFs } from '../src/core/tmux-server-guard.js';

const socketPath = '/tmp/bmx-census-unit/tmux-1001/botmux';
const header = 'Num       RefCount Protocol Flags    Type St Inode Path';
const clientRow = `00000000: 00000002 00000000 00000000 0001 03 101 ${socketPath}`;
const listenerRow = `00000000: 00000002 00000000 00010000 0001 01 120 ${socketPath}`;
const otherListenerRow = `00000000: 00000002 00000000 00010000 0001 01 122 ${socketPath}-other`;

interface FakeProcOptions {
  unixTable: string;
  procEntries?: string[];
  procReadDirThrows?: boolean;
  /** pid -> fd names under /proc/<pid>/fd (defaults to ['4']). */
  fdNames?: Record<string, string[]>;
  /** Exact readlink target per /proc/<pid>/fd/<fd>; defaults to the fixture topology. */
  linkTargets?: Record<string, string>;
}

interface FakeProcFs extends LinuxCensusFs {
  readdirPaths: string[];
  readlinkPaths: string[];
}

/** Hand-rolled /proc filesystem for the census seam: no vi.mock, so the file
 *  stays runnable on the Bun test leg as well as Vitest. */
function makeFakeProcFs(opts: FakeProcOptions): FakeProcFs {
  const readdirPaths: string[] = [];
  const readlinkPaths: string[] = [];
  return {
    readdirPaths,
    readlinkPaths,
    // The synthetic socket directory exists at its literal path in the fake world.
    realpathSync: (path) => path,
    readFileSync: (path) => {
      if (path === '/proc/net/unix') return opts.unixTable;
      throw new Error(`unexpected readFileSync: ${path}`);
    },
    readdirSync: (path) => {
      readdirPaths.push(path);
      if (path === '/proc') {
        if (opts.procReadDirThrows) throw new Error('unreadable directory');
        return opts.procEntries ?? ['201', '202'];
      }
      const fdMatch = /^\/proc\/(\d+)\/fd$/.exec(path);
      if (fdMatch) return opts.fdNames?.[fdMatch[1]!] ?? ['4'];
      throw new Error(`unexpected readdirSync: ${path}`);
    },
    readlinkSync: (path) => {
      readlinkPaths.push(path);
      const exact = opts.linkTargets?.[path];
      if (exact !== undefined) return exact;
      // Default topology: pid 202 owns the matching listening inode 120;
      // every other descriptor resolves to the unrelated inode 122.
      return path === '/proc/202/fd/4' ? 'socket:[120]' : 'socket:[122]';
    },
  };
}

describe('Linux tmux listener census (injected /proc fs)', () => {
  it('returns [] and skips the descriptor walk when the table has no matching listener', () => {
    const fake = makeFakeProcFs({ unixTable: [header, clientRow, otherListenerRow].join('\n') });
    expect(linuxListeningServerPids(socketPath, fake)).toEqual([]);
    // The performance contract: only the top-level /proc listing is read; no
    // per-pid fd directories are scanned and no descriptor links resolved.
    expect(fake.readdirPaths).toEqual(['/proc']);
    expect(fake.readlinkPaths).toEqual([]);
  });

  it('returns null when the /proc listing is unreadable, even with no matching inodes', () => {
    const fake = makeFakeProcFs({
      unixTable: [header, clientRow, otherListenerRow].join('\n'),
      procReadDirThrows: true,
    });
    expect(linuxListeningServerPids(socketPath, fake)).toBeNull();
  });

  it('walks descriptors for a matching listening inode and returns its owner pid', () => {
    const fake = makeFakeProcFs({ unixTable: [header, clientRow, listenerRow, otherListenerRow].join('\n') });
    expect(linuxListeningServerPids(socketPath, fake)).toEqual([202]);
    // Positive control: both candidate owners' descriptors are inspected and
    // the matching owner's link is among them (order is not part of the contract).
    expect(fake.readlinkPaths).toContain('/proc/201/fd/4');
    expect(fake.readlinkPaths).toContain('/proc/202/fd/4');
  });
});
