import { describe, expect, it } from 'vitest';
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveSandboxPinnedReadonlyDirectory } from '../src/adapters/backend/sandbox.js';
import { compileToBwrap, type FsPolicy } from '../src/adapters/cli/fs-policy.js';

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
