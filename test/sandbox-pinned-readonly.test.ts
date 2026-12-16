import { describe, expect, it } from 'vitest';
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, type BigIntStats } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveSandboxPinnedReadonlyDirectory } from '../src/adapters/backend/sandbox.js';
import { compileToBwrap, type FsPolicy } from '../src/adapters/cli/fs-policy.js';

const dirStats = (dev: bigint, ino: bigint): BigIntStats => ({ isDirectory: () => true, dev, ino } as unknown as BigIntStats);

describe('pinned read-only directory identity', () => {
  it('captures exact bigint dev/inode identity and returns the canonical path without another realpath', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'sandbox-pinned-dir-')));
    const dir = join(root, 'plugins');
    try {
      mkdirSync(dir);
      const expected = lstatSync(dir, { bigint: true });
      expect(resolveSandboxPinnedReadonlyDirectory(dir)).toEqual({
        path: dir,
        device: expected.dev.toString(),
        inode: expected.ino.toString(),
      });
      expect(resolveSandboxPinnedReadonlyDirectory(join(root, 'missing'))).toBeUndefined();
      const target = join(root, 'target');
      mkdirSync(target);
      symlinkSync(target, join(root, 'link'), 'dir');
      expect(() => resolveSandboxPinnedReadonlyDirectory(join(root, 'link')))
        .toThrow(/not a real directory/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects when realpath/stat resolves to a different identity (canonicalization window)', () => {
    // lstat sees the original directory (dev 1 / ino 100); between lstat and
    // realpath the leaf is swapped for another real directory (ino 200).
    expect(() => resolveSandboxPinnedReadonlyDirectory('/srv/plugins', {
      lstat: () => dirStats(1n, 100n),
      realpath: () => '/srv/plugins',
      stat: () => dirStats(1n, 200n),
    })).toThrow(/changed during canonicalization/);
    // A device change is equally rejected.
    expect(() => resolveSandboxPinnedReadonlyDirectory('/srv/plugins', {
      lstat: () => dirStats(1n, 100n),
      realpath: () => '/data00/plugins',
      stat: () => dirStats(2n, 100n),
    })).toThrow(/changed during canonicalization/);
  });

  it('accepts the injected sequence when lstat and post-realpath identity match', () => {
    const pin = resolveSandboxPinnedReadonlyDirectory('/srv/plugins', {
      lstat: () => dirStats(1n, 100n),
      realpath: () => '/data00/srv/plugins',
      stat: () => dirStats(1n, 100n),
    });
    expect(pin).toEqual({ path: '/data00/srv/plugins', device: '1', inode: '100' });
  });

  it('compiles only the matching readOnly rule as ro-bind-fd and refuses writable or projected ambiguity', () => {
    const policy: FsPolicy = {
      rules: [{ path: '/srv/plugins', access: 'readOnly', source: 'internal' }],
      net: true,
      writeRegexes: [],
    };
    const options = {
      emptyDir: '/sbx/empty', emptiesDir: '/sbx/empties', chdir: '/srv',
      pinnedReadOnlyDirectory: { path: '/srv/plugins', fd: 6 },
    };
    const pinned = compileToBwrap(policy, options).args;
    const index = pinned.indexOf('--ro-bind-fd');
    expect(pinned.slice(index, index + 3)).toEqual(['--ro-bind-fd', '6', '/srv/plugins']);
    expect(pinned).not.toContain('--ro-bind');
    expect(() => compileToBwrap({
      ...policy,
      rules: [{ path: '/srv/plugins', access: 'readWrite', source: 'internal' }],
    }, options)).toThrow(/requires a readOnly rule/);
    expect(() => compileToBwrap(policy, {
      ...options,
      directoryProjections: new Map([['/srv/plugins', []]]),
    })).toThrow(/cannot use a directory projection/);
  });
});
