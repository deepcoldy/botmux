import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const rmControl = vi.hoisted(() => ({ root: '', enabled: false, attempts: 0 }));
const fsControl = vi.hoisted(() => ({
  readdirCalls: [] as string[],
  foreignDevPrefix: '',
  onReaddir: undefined as undefined | ((path: string) => void),
}));
const mountControl = vi.hoisted(() => ({
  root: '',
  enabled: false,
  unknown: false,
  onCheck: undefined as undefined | ((path: string) => void),
}));
vi.mock('../src/utils/mounts.js', () => ({
  mountsAtOrUnder: (path: string) => {
    mountControl.onCheck?.(path);
    if (mountControl.unknown) return null;
    if (!mountControl.enabled || !mountControl.root) return [];
    const pathPrefix = path.endsWith('/') ? path : `${path}/`;
    // Match real mountsAtOrUnder semantics: mounts AT or BELOW `path`, never above.
    const matches = mountControl.root === path || mountControl.root.startsWith(pathPrefix);
    return matches ? [mountControl.root] : [];
  },
}));

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const stillReadonly = (root: string): boolean => {
    let entry;
    try { entry = lstatSync(root); } catch { return false; }
    if ((entry.mode & 0o200) === 0) return true;
    if (!entry.isDirectory() || entry.isSymbolicLink()) return false;
    return readdirSync(root).some(name => stillReadonly(join(root, name)));
  };
  return {
    ...actual,
    lstat: async (path: Parameters<typeof actual.lstat>[0], options?: Parameters<typeof actual.lstat>[1]) => {
      const stat = await actual.lstat(path, options as any);
      const spelling = String(path);
      if (fsControl.foreignDevPrefix
        && (spelling === fsControl.foreignDevPrefix || spelling.startsWith(`${fsControl.foreignDevPrefix}/`))) {
        return new Proxy(stat, {
          get(target, prop, receiver) {
            if (prop === 'dev') return (typeof target.dev === 'bigint' ? target.dev + 999n : target.dev + 999);
            const value = Reflect.get(target, prop, receiver);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      }
      return stat;
    },
    readdir: async (path: Parameters<typeof actual.readdir>[0], options?: Parameters<typeof actual.readdir>[1]) => {
      const spelling = String(path);
      fsControl.readdirCalls.push(spelling);
      fsControl.onReaddir?.(spelling);
      return actual.readdir(path, options as any);
    },
    rm: async (path: Parameters<typeof actual.rm>[0], options?: Parameters<typeof actual.rm>[1]) => {
      const spelling = String(path);
      if (rmControl.enabled && spelling.startsWith(rmControl.root) && stillReadonly(spelling)) {
        rmControl.attempts++;
        throw Object.assign(new Error('simulated non-root readonly tree'), { code: 'EACCES' });
      }
      return actual.rm(path, options);
    },
  };
});

import { cleanupSessionTempDir, ensureSessionTempDir, sweepOrphanSessionTempDirs } from '../src/core/session-temp.js';

let home: string;
const aliases: string[] = [];
const readonlyTree = (root: string) => {
  mkdirSync(join(root, 'nested', 'deep'), { recursive: true });
  writeFileSync(join(root, 'nested', 'deep', 'artifact'), 'readonly');
  chmodSync(join(root, 'nested', 'deep', 'artifact'), 0o444);
  chmodSync(join(root, 'nested', 'deep'), 0o555);
  chmodSync(join(root, 'nested'), 0o555);
  chmodSync(root, 0o555);
};

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'botmux-session-temp-readonly-'));
  vi.stubEnv('HOME', home);
  rmControl.root = '';
  rmControl.enabled = false;
  rmControl.attempts = 0;
  fsControl.readdirCalls = [];
  fsControl.foreignDevPrefix = '';
  fsControl.onReaddir = undefined;
  mountControl.root = '';
  mountControl.enabled = false;
  mountControl.unknown = false;
  mountControl.onCheck = undefined;
});

afterEach(() => {
  rmControl.enabled = false;
  fsControl.foreignDevPrefix = '';
  mountControl.enabled = false;
  mountControl.unknown = false;
  for (const alias of aliases.splice(0)) {
    try { if (readlinkSync(alias).startsWith(home)) unlinkSync(alias); } catch { /* no alias on this platform */ }
  }
  rmSync(home, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe('readonly session scratch removal', () => {
  it('repairs a detached 0555 tree after EACCES and retries close cleanup', async () => {
    const data = join(home, 'data');
    const path = ensureSessionTempDir(data, 'readonly-close');
    aliases.push(dirname(dirname(path)));
    readonlyTree(path);
    rmControl.root = realpathSync(path);
    rmControl.enabled = true;

    await cleanupSessionTempDir(data, 'readonly-close');

    expect(rmControl.attempts).toBeGreaterThan(0);
    expect(existsSync(path)).toBe(false);
  });

  it('uses the same permission repair for a crashed remover’s detached sweep entry', async () => {
    const data = join(home, 'data');
    const path = ensureSessionTempDir(data, 'readonly-detached');
    aliases.push(dirname(dirname(path)));
    const detached = `${realpathSync(path)}.retired-4242-0011223344556677`;
    renameSync(realpathSync(path), detached);
    readonlyTree(detached);
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(detached, old, old);
    rmControl.root = detached;
    rmControl.enabled = true;

    const removed = await sweepOrphanSessionTempDirs(data, new Set(), {
      liveReferences: async () => new Set<string>(),
    });

    expect(rmControl.attempts).toBeGreaterThan(0);
    expect(removed).toEqual([detached]);
    expect(existsSync(detached)).toBe(false);
  });

  it('keeps an idle-active tree when a nested write lands after the final root observation', async () => {
    const data = join(home, 'data');
    const path = ensureSessionTempDir(data, 'active-final-write');
    aliases.push(dirname(dirname(path)));
    const leaf = realpathSync(path);
    mkdirSync(join(path, 'nested'));
    const artifact = join(path, 'nested', 'artifact');
    writeFileSync(artifact, 'old');
    const old = new Date(Date.now() - 10 * 24 * 60 * 60_000);
    utimesSync(artifact, old, old);
    utimesSync(join(path, 'nested'), old, old);
    utimesSync(path, old, old);
    let injected = false;
    // Inject the nested write ONLY when retireSessionTempPath checks the leaf
    // itself (after the initial scan and after observed = lstatSync(leaf)), so
    // only the final whole-tree scan inside the claim lock can catch it.
    mountControl.onCheck = checkedPath => {
      if (!injected && checkedPath === leaf) {
        injected = true;
        writeFileSync(artifact, 'fresh');
      }
    };

    const removed = await sweepOrphanSessionTempDirs(data, new Set(['active-final-write']), {
      root: realpathSync(join(home, '.cache', 'botmux', 'session-tmp')),
      idleMaxDays: 7,
      liveReferences: async () => new Set<string>(),
    });

    expect(injected).toBe(true);
    expect(removed).toEqual([]);
    expect(readFileSync(artifact, 'utf8')).toBe('fresh');
  });

  it('skips a mounted active tree before walking its descendants', async () => {
    const data = join(home, 'data');
    const path = ensureSessionTempDir(data, 'active-mounted-overlay');
    aliases.push(dirname(dirname(path)));
    const leaf = realpathSync(path);
    const merged = join(leaf, 'sandbox', 'subroots', '1', 'merged');
    mkdirSync(join(merged, 'huge'), { recursive: true });
    writeFileSync(join(merged, 'huge', 'file'), 'overlay-lowerdir');
    const old = new Date(Date.now() - 10 * 24 * 60 * 60_000);
    for (const p of [join(merged, 'huge', 'file'), join(merged, 'huge'), merged, join(leaf, 'sandbox', 'subroots', '1'), join(leaf, 'sandbox', 'subroots'), join(leaf, 'sandbox'), leaf]) {
      utimesSync(p, old, old);
    }
    mountControl.root = merged;
    mountControl.enabled = true;
    const probe = vi.fn(async () => new Set<string>());
    fsControl.readdirCalls = [];

    const removed = await sweepOrphanSessionTempDirs(data, new Set(['active-mounted-overlay']), {
      root: realpathSync(join(home, '.cache', 'botmux', 'session-tmp')),
      idleMaxDays: 7,
      liveReferences: probe,
    });

    expect(removed).toEqual([]);
    expect(probe).not.toHaveBeenCalled();
    expect(fsControl.readdirCalls.some(p => p === leaf || p.startsWith(`${leaf}/`))).toBe(false);
    expect(readFileSync(join(merged, 'huge', 'file'), 'utf8')).toBe('overlay-lowerdir');
  });

  it('fails closed without walking active trees when mountinfo is unreadable', async () => {
    const data = join(home, 'data');
    const active = ensureSessionTempDir(data, 'active-unknown-mounts');
    const orphan = ensureSessionTempDir(data, 'orphan-unknown-mounts');
    aliases.push(dirname(dirname(active)));
    const activeLeaf = realpathSync(active);
    const orphanLeaf = realpathSync(orphan);
    mkdirSync(join(activeLeaf, 'nested'));
    const old = new Date(Date.now() - 10 * 24 * 60 * 60_000);
    utimesSync(join(activeLeaf, 'nested'), old, old);
    utimesSync(activeLeaf, old, old);
    utimesSync(orphanLeaf, old, old);
    mountControl.unknown = true;
    const probe = vi.fn(async () => new Set<string>());
    fsControl.readdirCalls = [];

    const removed = await sweepOrphanSessionTempDirs(data, new Set(['active-unknown-mounts']), {
      root: realpathSync(join(home, '.cache', 'botmux', 'session-tmp')),
      idleMaxDays: 7,
      liveReferences: probe,
    });

    expect(removed).toEqual([]);
    expect(probe).not.toHaveBeenCalled();
    expect(fsControl.readdirCalls).toEqual([]);
    expect(existsSync(activeLeaf)).toBe(true);
    expect(existsSync(orphanLeaf)).toBe(true);
  });

  it('stops walking an active tree at a filesystem boundary (different st_dev)', async () => {
    const data = join(home, 'data');
    const path = ensureSessionTempDir(data, 'active-cross-dev');
    aliases.push(dirname(dirname(path)));
    const leaf = realpathSync(path);
    const foreignMount = join(leaf, 'raced-in-mount');
    mkdirSync(join(foreignMount, 'deep'), { recursive: true });
    writeFileSync(join(foreignMount, 'deep', 'item'), 'lowerdir');
    const old = new Date(Date.now() - 10 * 24 * 60 * 60_000);
    for (const p of [join(foreignMount, 'deep', 'item'), join(foreignMount, 'deep'), foreignMount, leaf]) {
      utimesSync(p, old, old);
    }
    fsControl.foreignDevPrefix = foreignMount;
    fsControl.readdirCalls = [];
    const probe = vi.fn(async () => new Set<string>());

    const removed = await sweepOrphanSessionTempDirs(data, new Set(['active-cross-dev']), {
      root: realpathSync(join(home, '.cache', 'botmux', 'session-tmp')),
      idleMaxDays: 7,
      liveReferences: probe,
    });

    expect(removed).toEqual([]);
    expect(probe).not.toHaveBeenCalled();
    expect(fsControl.readdirCalls.some(p => p === foreignMount || p.startsWith(`${foreignMount}/`))).toBe(false);
  });

  it('short-circuits idle walks immediately when root or a child is fresher than idleMaxDays', async () => {
    const data = join(home, 'data');
    const freshRoot = ensureSessionTempDir(data, 'active-fresh-root');
    const freshChild = ensureSessionTempDir(data, 'active-fresh-child');
    aliases.push(dirname(dirname(freshRoot)));
    const freshRootLeaf = realpathSync(freshRoot);
    const freshChildLeaf = realpathSync(freshChild);
    mkdirSync(join(freshRootLeaf, 'deep', 'sub'), { recursive: true });
    writeFileSync(join(freshRootLeaf, 'deep', 'sub', 'a'), 'x');
    const freshDate = new Date(Date.now() - 6 * 60_000);
    utimesSync(freshRootLeaf, freshDate, freshDate);

    mkdirSync(join(freshChildLeaf, 'deep', 'sub'), { recursive: true });
    writeFileSync(join(freshChildLeaf, 'deep', 'sub', 'a'), 'x');
    const old = new Date(Date.now() - 10 * 24 * 60 * 60_000);
    utimesSync(join(freshChildLeaf, 'deep', 'sub', 'a'), old, old);
    utimesSync(join(freshChildLeaf, 'deep', 'sub'), old, old);
    utimesSync(join(freshChildLeaf, 'deep'), freshDate, freshDate);
    utimesSync(freshChildLeaf, old, old);

    fsControl.readdirCalls = [];
    const removed = await sweepOrphanSessionTempDirs(data, new Set(['active-fresh-root', 'active-fresh-child']), {
      root: realpathSync(join(home, '.cache', 'botmux', 'session-tmp')),
      idleMaxDays: 7,
      liveReferences: async () => new Set<string>(),
    });

    expect(removed).toEqual([]);
    // Fresh root rejected at depth 0 without ever reading its directory.
    expect(fsControl.readdirCalls.some(p => p === freshRootLeaf || p.startsWith(`${freshRootLeaf}/`))).toBe(false);
    // Fresh child directory rejected before descending into its children.
    expect(fsControl.readdirCalls.some(p => p === join(freshChildLeaf, 'deep') || p.startsWith(`${join(freshChildLeaf, 'deep')}/`))).toBe(false);
  });

  it('still sweeps child sessions when the configured sessionTmpRoot itself is a mountpoint', async () => {
    const data = join(home, 'data');
    const path = ensureSessionTempDir(data, 'orphan-under-mounted-root');
    aliases.push(dirname(dirname(path)));
    const root = realpathSync(join(home, '.cache', 'botmux', 'session-tmp'));
    const leaf = realpathSync(path);
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(leaf, old, old);
    mountControl.root = root;
    mountControl.enabled = true;

    const removed = await sweepOrphanSessionTempDirs(data, new Set(), {
      root,
      liveReferences: async () => new Set<string>(),
    });

    expect(removed).toEqual([leaf]);
    expect(existsSync(leaf)).toBe(false);
  });

  it('skips an entire profile when root/<profile> itself is a submount during default orphan sweep and close cleanup', async () => {
    const data = join(home, 'data');
    const path = ensureSessionTempDir(data, 'orphan-under-mounted-profile');
    aliases.push(dirname(dirname(path)));
    const root = realpathSync(join(home, '.cache', 'botmux', 'session-tmp'));
    const leaf = realpathSync(path);
    const profileDir = dirname(leaf);
    const artifact = join(leaf, 'bind-source-file');
    writeFileSync(artifact, 'must-survive');
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(artifact, old, old);
    utimesSync(leaf, old, old);
    mountControl.root = profileDir;
    mountControl.enabled = true;
    const probe = vi.fn(async () => new Set<string>());
    fsControl.readdirCalls = [];

    // Default idleMaxDays = 0 orphan sweep must not touch anything under mounted profileDir.
    const removed = await sweepOrphanSessionTempDirs(data, new Set(), {
      root,
      liveReferences: probe,
    });

    expect(removed).toEqual([]);
    expect(probe).not.toHaveBeenCalled();
    expect(fsControl.readdirCalls.some(p => p === profileDir || p.startsWith(`${profileDir}/`))).toBe(false);
    expect(readFileSync(artifact, 'utf8')).toBe('must-survive');

    // Close cleanup must also refuse to retire a leaf under a mounted profileDir.
    await expect(cleanupSessionTempDir(data, 'orphan-under-mounted-profile')).rejects.toMatchObject({ code: 'EBUSY' });
    expect(readFileSync(artifact, 'utf8')).toBe('must-survive');
  });

  it('skips only the mounted session while still sweeping unmounted siblings in the same profile', async () => {
    const data = join(home, 'data');
    const mounted = ensureSessionTempDir(data, 'sibling-mounted');
    const unmounted = ensureSessionTempDir(data, 'sibling-unmounted');
    aliases.push(dirname(dirname(mounted)));
    const root = realpathSync(join(home, '.cache', 'botmux', 'session-tmp'));
    const mountedLeaf = realpathSync(mounted);
    const unmountedLeaf = realpathSync(unmounted);
    const submount = join(mountedLeaf, 'sub', 'merged');
    mkdirSync(submount, { recursive: true });
    writeFileSync(join(submount, 'keep'), 'mounted');
    writeFileSync(join(unmountedLeaf, 'drop'), 'orphan');
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(mountedLeaf, old, old);
    utimesSync(unmountedLeaf, old, old);
    mountControl.root = submount;
    mountControl.enabled = true;

    const removed = await sweepOrphanSessionTempDirs(data, new Set(), {
      root,
      liveReferences: async () => new Set<string>(),
    });

    expect(removed).toEqual([unmountedLeaf]);
    expect(existsSync(unmountedLeaf)).toBe(false);
    expect(readFileSync(join(submount, 'keep'), 'utf8')).toBe('mounted');
  });

  it('refuses to detach and recursively remove a tree that is still mounted', async () => {
    const data = join(home, 'data');
    const path = ensureSessionTempDir(data, 'mounted-close');
    aliases.push(dirname(dirname(path)));
    writeFileSync(join(path, 'artifact'), 'keep');
    mountControl.root = realpathSync(path);
    mountControl.enabled = true;

    await expect(cleanupSessionTempDir(data, 'mounted-close')).rejects.toMatchObject({ code: 'EBUSY' });

    expect(readFileSync(join(path, 'artifact'), 'utf8')).toBe('keep');
  });

  it('refuses to chmod across a filesystem boundary during readonly permission repair', async () => {
    const data = join(home, 'data');
    const path = ensureSessionTempDir(data, 'readonly-cross-dev');
    aliases.push(dirname(dirname(path)));
    const leaf = realpathSync(path);
    const detached = `${leaf}.retired-4242-0011223344556677`;
    renameSync(leaf, detached);
    readonlyTree(detached);
    const foreignDir = join(detached, 'nested');
    fsControl.foreignDevPrefix = foreignDir;
    rmControl.root = detached;
    rmControl.enabled = true;
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(detached, old, old);

    const removed = await sweepOrphanSessionTempDirs(data, new Set(), {
      liveReferences: async () => new Set<string>(),
    });

    expect(removed).toEqual([]);
    expect(existsSync(detached)).toBe(true);
    // Restore permissions for afterEach cleanup.
    chmodSync(detached, 0o700);
    chmodSync(foreignDir, 0o700);
    chmodSync(join(foreignDir, 'deep'), 0o700);
  });

  it('aborts rename when claim-lock ownership is stolen mid-async beforeRetire scan', async () => {
    const data = join(home, 'data');
    const path = ensureSessionTempDir(data, 'active-lock-stolen-mid-scan');
    aliases.push(dirname(dirname(path)));
    const leaf = realpathSync(path);
    const lock = `${leaf}.claim-lock`;
    mkdirSync(join(leaf, 'nested'));
    writeFileSync(join(leaf, 'nested', 'item'), 'old');
    const old = new Date(Date.now() - 10 * 24 * 60 * 60_000);
    utimesSync(join(leaf, 'nested', 'item'), old, old);
    utimesSync(join(leaf, 'nested'), old, old);
    utimesSync(leaf, old, old);

    let stolen = false;
    let readdirNestedCount = 0;
    const successorToken = `${process.pid}-aaaaaaaaaaaaaaaaaaaaaaaa`;
    fsControl.onReaddir = dir => {
      if (dir !== join(leaf, 'nested')) return;
      readdirNestedCount++;
      // 1st call is initial scan; 2nd call is inside retireSessionTempPath's async beforeRetire.
      if (readdirNestedCount === 2 && !stolen) {
        stolen = true;
        rmSync(lock, { recursive: true, force: true });
        mkdirSync(lock, { mode: 0o700 });
        writeFileSync(join(lock, 'owner'), successorToken, { mode: 0o600 });
      }
    };

    try {
      const removed = await sweepOrphanSessionTempDirs(data, new Set(['active-lock-stolen-mid-scan']), {
        root: realpathSync(join(home, '.cache', 'botmux', 'session-tmp')),
        idleMaxDays: 7,
        liveReferences: async () => new Set<string>(),
      });

      expect(stolen).toBe(true);
      expect(removed).toEqual([]);
      expect(existsSync(leaf)).toBe(true);
      expect(readFileSync(join(lock, 'owner'), 'utf8')).toBe(successorToken);
    } finally {
      rmSync(lock, { recursive: true, force: true });
    }
  });

  it('aborts rename when a mount appears mid-async beforeRetire scan', async () => {
    const data = join(home, 'data');
    const path = ensureSessionTempDir(data, 'active-mount-mid-scan');
    aliases.push(dirname(dirname(path)));
    const leaf = realpathSync(path);
    mkdirSync(join(leaf, 'nested'));
    writeFileSync(join(leaf, 'nested', 'item'), 'old');
    const old = new Date(Date.now() - 10 * 24 * 60 * 60_000);
    utimesSync(join(leaf, 'nested', 'item'), old, old);
    utimesSync(join(leaf, 'nested'), old, old);
    utimesSync(leaf, old, old);

    let mountInjected = false;
    let readdirNestedCount = 0;
    fsControl.onReaddir = dir => {
      if (dir !== join(leaf, 'nested')) return;
      readdirNestedCount++;
      // 2nd call is inside retireSessionTempPath's async beforeRetire, AFTER initial mount check.
      if (readdirNestedCount === 2 && !mountInjected) {
        mountInjected = true;
        mountControl.root = join(leaf, 'nested');
        mountControl.enabled = true;
      }
    };

    const removed = await sweepOrphanSessionTempDirs(data, new Set(['active-mount-mid-scan']), {
      root: realpathSync(join(home, '.cache', 'botmux', 'session-tmp')),
      idleMaxDays: 7,
      liveReferences: async () => new Set<string>(),
    });

    expect(mountInjected).toBe(true);
    expect(removed).toEqual([]);
    expect(existsSync(leaf)).toBe(true);
  });

  it('aborts rename when root mtime is refreshed during the async final idle scan', async () => {
    const data = join(home, 'data');
    const path = ensureSessionTempDir(data, 'active-root-touched-mid-scan');
    aliases.push(dirname(dirname(path)));
    const leaf = realpathSync(path);
    mkdirSync(join(leaf, 'nested'));
    writeFileSync(join(leaf, 'nested', 'item'), 'old');
    const old = new Date(Date.now() - 10 * 24 * 60 * 60_000);
    utimesSync(join(leaf, 'nested', 'item'), old, old);
    utimesSync(join(leaf, 'nested'), old, old);
    utimesSync(leaf, old, old);

    let touched = false;
    let readdirNestedCount = 0;
    fsControl.onReaddir = dir => {
      if (dir !== join(leaf, 'nested')) return;
      readdirNestedCount++;
      // Runs inside final isIdle AFTER rootEntry was already lstat'd.
      if (readdirNestedCount === 2 && !touched) {
        touched = true;
        const fresh = new Date();
        utimesSync(leaf, fresh, fresh);
      }
    };

    const removed = await sweepOrphanSessionTempDirs(data, new Set(['active-root-touched-mid-scan']), {
      root: realpathSync(join(home, '.cache', 'botmux', 'session-tmp')),
      idleMaxDays: 7,
      liveReferences: async () => new Set<string>(),
    });

    expect(touched).toBe(true);
    expect(removed).toEqual([]);
    expect(existsSync(leaf)).toBe(true);
  });
});
