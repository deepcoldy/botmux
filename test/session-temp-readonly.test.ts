import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const rmControl = vi.hoisted(() => ({ root: '', enabled: false, attempts: 0 }));
const mountControl = vi.hoisted(() => ({ root: '', enabled: false, onCheck: undefined as undefined | (() => void) }));
vi.mock('../src/utils/mounts.js', () => ({
  mountsAtOrUnder: (path: string) => {
    const hook = mountControl.onCheck;
    mountControl.onCheck = undefined;
    hook?.();
    return mountControl.enabled && path.startsWith(mountControl.root) ? [mountControl.root] : [];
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
  mountControl.root = '';
  mountControl.enabled = false;
  mountControl.onCheck = undefined;
});

afterEach(() => {
  rmControl.enabled = false;
  mountControl.enabled = false;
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
    mkdirSync(join(path, 'nested'));
    const artifact = join(path, 'nested', 'artifact');
    writeFileSync(artifact, 'old');
    const old = new Date(Date.now() - 10 * 24 * 60 * 60_000);
    utimesSync(artifact, old, old);
    utimesSync(join(path, 'nested'), old, old);
    utimesSync(path, old, old);
    mountControl.onCheck = () => { writeFileSync(artifact, 'fresh'); };

    const removed = await sweepOrphanSessionTempDirs(data, new Set(['active-final-write']), {
      root: realpathSync(join(home, '.cache', 'botmux', 'session-tmp')),
      idleMaxDays: 7,
      liveReferences: async () => new Set<string>(),
    });

    expect(removed).toEqual([]);
    expect(readFileSync(artifact, 'utf8')).toBe('fresh');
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
});
