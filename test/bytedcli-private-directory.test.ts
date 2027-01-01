import './helpers/require-fenced-data-dir.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  chmodSync, closeSync, constants, existsSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync,
  realpathSync, renameSync, rmSync, symlinkSync, type OpenMode, type PathLike,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ensureBytedcliPrivateDirectory } from '../src/core/bytedcli-audit-lock.js';
import { BytedcliRegistryStore, type BytedcliRegistryStoreIo } from '../src/core/bytedcli-registry-store.js';
import { createBytedcliRegistrySeed } from '../src/core/bytedcli-registry-seed.js';
import { BytedcliBrokerAudit, type BytedcliAuditRecord } from '../src/core/bytedcli-broker-audit.js';

const roots: string[] = [];
const traverseOnlyDirectories: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of traverseOnlyDirectories.splice(0)) chmodSync(directory, 0o700);
  for (const directory of roots.splice(0)) rmSync(directory, { recursive: true, force: true });
});
function root(): string {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'bytedcli-private-directory-')));
  roots.push(directory);
  return directory;
}
function traverseOnlyLayout(mode = 0o111): { shared: string; ownedHome: string } {
  const base = root(), shared = join(base, 'shared-homes'), ownedHome = join(shared, 'alice');
  mkdirSync(ownedHome, { recursive: true, mode: 0o700 });
  chmodSync(ownedHome, 0o700);
  chmodSync(shared, mode);
  traverseOnlyDirectories.push(shared);
  return { shared, ownedHome };
}
function injectedError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`injected ${code}`), { code });
}
function openWithFault(fault: (path: string) => void): typeof openSync {
  return ((path: PathLike, flags: OpenMode, mode?: number | null) => {
    fault(String(path));
    return openSync(path, flags, mode);
  }) as typeof openSync;
}
const mkdirWithDarwinAccessPerms = ((path: PathLike, options: { mode: number }) => {
  // Darwin's mkdir(2) applies ACCESSPERMS and silently strips S_ISVTX.
  mkdirSync(path, { ...options, mode: options.mode & 0o777 });
}) as typeof mkdirSync;
function hasPendingCreationMode(path: string): boolean {
  const mode = lstatSync(path).mode;
  // Pending is a private, readable/traversable directory whose owner-write bit
  // is still absent. Finalization adds owner-write and produces exact 0700.
  return (mode & 0o277) === 0 && (mode & 0o500) === 0o500;
}

describe('private directories below traverse-only ancestors', () => {
  it.each(['EACCES', 'EPERM'])('skips only the rejected open of a pre-existing ancestor (%s)', code => {
    const { shared, ownedHome } = traverseOnlyLayout();
    const leaf = join(ownedHome, '.botmux', 'registry');
    const attempts: string[] = [], synced: string[] = [], descriptors = new Map<number, string>();
    const openDirectory = openWithFault(path => {
      attempts.push(path);
      if (path === shared) throw injectedError(code);
    });
    const recordingOpen: typeof openSync = (path, flags, mode) => {
      const fd = openDirectory(path, flags, mode);
      descriptors.set(fd, String(path));
      return fd;
    };
    const sync = (fd: number) => {
      const path = descriptors.get(fd);
      if (path) synced.push(path);
      fsyncSync(fd);
    };

    ensureBytedcliPrivateDirectory(leaf, sync, recordingOpen);

    expect(attempts).toContain(shared);
    expect(synced).not.toContain(shared);
    expect(synced).toContain(leaf);
    expect(synced).toContain(join(ownedHome, '.botmux'));
  });

  it.each(['EACCES', 'EPERM'])('does not skip %s when opening a directory created by this call', code => {
    const { ownedHome } = traverseOnlyLayout();
    const created = join(ownedHome, 'new-private'), leaf = join(created, 'leaf');
    const openDirectory = openWithFault(path => {
      if (path === created) throw injectedError(code);
    });
    expect(() => ensureBytedcliPrivateDirectory(leaf, fsyncSync, openDirectory)).toThrow(code);
  });

  it.each(['EACCES', 'EPERM'])('does not skip an unreadable direct parent after creating its child (%s)', code => {
    const { ownedHome } = traverseOnlyLayout();
    const created = join(ownedHome, 'new-private'), leaf = join(created, 'leaf');
    let nestedChecked = false;
    const openDirectory = openWithFault(path => {
      if (path !== ownedHome || !existsSync(created)) return;
      if (!nestedChecked) {
        nestedChecked = true;
        expect(() => ensureBytedcliPrivateDirectory(leaf, fsyncSync, openDirectory)).toThrow(code);
      }
      throw injectedError(code);
    });
    expect(() => ensureBytedcliPrivateDirectory(leaf, fsyncSync, openDirectory)).toThrow(code);
    expect(nestedChecked).toBe(true);
    // A retry sees the partially initialized tree as preexisting; it must not
    // turn the same missing private-parent barrier into a successful pass.
    expect(() => ensureBytedcliPrivateDirectory(leaf, fsyncSync, openDirectory)).toThrow(code);
  });

  it.each(['EACCES', 'EPERM', 'EIO'])('does not skip %s when opening the private leaf', code => {
    const { ownedHome } = traverseOnlyLayout(), leaf = join(ownedHome, 'private');
    mkdirSync(leaf, { mode: 0o700 });
    const openDirectory = openWithFault(path => {
      if (path === leaf) throw injectedError(code);
    });
    expect(() => ensureBytedcliPrivateDirectory(leaf, fsyncSync, openDirectory)).toThrow(code);
  });

  // Fault injection needs the parent really openable before the child exists,
  // otherwise an unprivileged runner hits real EACCES first. 0755 is still
  // non-private and caller-writable; real 0311/0333 are covered below.
  it.each(['EACCES', 'EPERM'])('keeps the parent barrier strict for a caller-writable non-private direct parent (%s)', code => {
    const { ownedHome } = traverseOnlyLayout(0o755);
    chmodSync(ownedHome, 0o755);
    traverseOnlyDirectories.push(ownedHome);
    const created = join(ownedHome, 'new-private'), leaf = join(created, 'leaf');
    let nestedChecked = false;
    const openDirectory = openWithFault(path => {
      if (path !== ownedHome || !existsSync(created)) return;
      if (!nestedChecked) {
        nestedChecked = true;
        // The child already exists inside the overlapping call; its presence
        // must not erase the missing parent-directory durability barrier.
        expect(() => ensureBytedcliPrivateDirectory(leaf, fsyncSync, openDirectory)).toThrow(code);
      }
      throw injectedError(code);
    });
    expect(() => ensureBytedcliPrivateDirectory(leaf, fsyncSync, openDirectory)).toThrow(code);
    expect(nestedChecked).toBe(true);
    expect(existsSync(created)).toBe(true);
    // A retry sees the partially initialized tree as preexisting. A non-private
    // but caller-writable parent may still own that incomplete creation barrier.
    expect(() => ensureBytedcliPrivateDirectory(leaf, fsyncSync, openDirectory)).toThrow(code);
  });

  it.skipIf(!process.getuid || process.getuid() === 0)(
    'fails closed on a real caller-writable unreadable 0311/0333 direct parent', () => {
      for (const mode of [0o311, 0o333]) {
        const { ownedHome } = traverseOnlyLayout();
        chmodSync(ownedHome, mode);
        traverseOnlyDirectories.push(ownedHome);
        expect(() => ensureBytedcliPrivateDirectory(join(ownedHome, 'new-private', 'leaf')))
          .toThrow(/EACCES|EPERM/);
      }
    });

  it.each(['EACCES', 'EPERM'])('retains the pending parent barrier after permissions are revoked (%s)', code => {
    const { ownedHome } = traverseOnlyLayout();
    chmodSync(ownedHome, 0o733);
    traverseOnlyDirectories.push(ownedHome);
    const created = join(ownedHome, 'new-private'), leaf = join(created, 'leaf');
    const firstOpen = openWithFault(path => {
      if (path !== ownedHome || !existsSync(created)) return;
      chmodSync(ownedHome, 0o111);
      throw injectedError(code);
    });
    expect(() => ensureBytedcliPrivateDirectory(leaf, fsyncSync, firstOpen)).toThrow(code);
    expect(hasPendingCreationMode(created)).toBe(true);

    let nestedChecked = false;
    const retryOpen = openWithFault(path => {
      if (path !== ownedHome) return;
      if (!nestedChecked) {
        nestedChecked = true;
        // A fresh ensure call has no in-memory created set, just like a new
        // process. Both it and the outer retry must honor the pending marker.
        expect(() => ensureBytedcliPrivateDirectory(leaf, fsyncSync, retryOpen)).toThrow(code);
      }
      throw injectedError(code);
    });
    expect(() => ensureBytedcliPrivateDirectory(leaf, fsyncSync, retryOpen)).toThrow(code);
    expect(nestedChecked).toBe(true);
    expect(existsSync(leaf)).toBe(false);

    chmodSync(ownedHome, 0o733);
    expect(() => ensureBytedcliPrivateDirectory(leaf)).not.toThrow();
    for (const directory of [created, leaf]) expect(lstatSync(directory).mode & 0o7777).toBe(0o700);
  });

  it.skipIf(!process.getuid || !process.getgid || !process.getgroups).each([
    { kind: 'other', mode: 0o333 }, { kind: 'group', mode: 0o331 },
  ])('keeps an unreadable $kind-writable ancestor strict', ({ kind, mode }) => {
    const { shared, ownedHome } = traverseOnlyLayout();
    chmodSync(shared, mode);
    const uid = process.getuid!(), gid = process.getgid!();
    vi.spyOn(process, 'getuid').mockReturnValue(uid + 1);
    if (kind === 'other') {
      vi.spyOn(process, 'getgid').mockReturnValue(gid + 1);
      vi.spyOn(process, 'getgroups').mockReturnValue([gid + 1]);
    }
    const openDirectory = openWithFault(path => {
      if (path === shared) throw injectedError('EACCES');
    });
    expect(() => ensureBytedcliPrivateDirectory(join(ownedHome, 'private'), fsyncSync, openDirectory))
      .toThrow('EACCES');
  });

  it.each(['EIO', 'ENOSPC'])('does not mistake an ancestor %s for a permission-only open failure', code => {
    const { shared, ownedHome } = traverseOnlyLayout(), leaf = join(ownedHome, 'private');
    const openDirectory = openWithFault(path => {
      if (path === shared) throw injectedError(code);
    });
    expect(() => ensureBytedcliPrivateDirectory(leaf, fsyncSync, openDirectory)).toThrow(code);
  });

  it('still propagates fsync errors from an ancestor that could be opened', () => {
    const { shared, ownedHome } = traverseOnlyLayout(0o755), leaf = join(ownedHome, 'private');
    const descriptors = new Map<number, string>();
    const openDirectory: typeof openSync = (path, flags, mode) => {
      const fd = openSync(path, flags, mode);
      descriptors.set(fd, String(path));
      return fd;
    };
    const sync = (fd: number) => {
      if (descriptors.get(fd) === shared) throw injectedError('EIO');
      fsyncSync(fd);
    };
    expect(() => ensureBytedcliPrivateDirectory(leaf, sync, openDirectory)).toThrow('EIO');
  });

  it('completes registry bootstrap, reads, writes, history and rollback below an unwritable traverse-only ancestor', () => {
    const { shared, ownedHome } = traverseOnlyLayout();
    const privateRoot = join(ownedHome, '.botmux', 'host-authority', 'bytedcli-broker');
    let sharedOpenAttempts = 0;
    const io: Partial<BytedcliRegistryStoreIo> = {
      openSync: openWithFault(path => {
        if (path === shared) {
          sharedOpenAttempts++;
          throw injectedError('EACCES');
        }
      }),
    };
    const seed = createBytedcliRegistrySeed();
    const store = new BytedcliRegistryStore(privateRoot, () => seed, io);

    const initial = store.read();
    const changed = store.apply({ ...seed, unmatched: { effect: 'unknown', identity: 'deny' } },
      initial.revision, undefined, initial.activationRevision);
    expect(store.history()).toHaveLength(2);
    expect(store.rollback(initial.revision, changed.revision, undefined, changed.activationRevision).revision)
      .toBe(initial.revision);

    const restarted = new BytedcliRegistryStore(privateRoot, () => { throw new Error('seed_must_not_run'); }, io);
    expect(restarted.read().revision).toBe(initial.revision);
    expect(restarted.read().registry).toEqual(initial.registry);
    expect(sharedOpenAttempts).toBeGreaterThan(0);
  });

  // Root can bypass 0711 with CAP_DAC_OVERRIDE. The injected-open cases above
  // stay deterministic there; this case adds a real unprivileged run where available.
  it.skipIf(process.platform === 'win32' || !process.getuid || process.getuid() === 0)(
    'persists broker audit records and acquires the commit lock below a real 0111 ancestor', async () => {
      const { shared, ownedHome } = traverseOnlyLayout(0o111);
      let denied = false;
      let fd: number | undefined;
      try {
        expect(() => { fd = openSync(shared, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); })
          .toThrow(/EACCES|EPERM/);
        denied = true;
      } finally { if (fd !== undefined) closeSync(fd); }
      expect(denied).toBe(true);
      const dataDir = join(ownedHome, '.botmux', 'data');
      const auditRoot = join(dataDir, 'bytedcli-audit', 'session-A');
      const record: BytedcliAuditRecord = {
        phase: 'intent', daemonBootId: 'boot', botAppId: 'app', sessionId: 'session-A', turnId: 'turn',
        identityTurnId: 'turn', workerGeneration: 1, dispatchAttempt: 0, policyFingerprint: 'sha256:policy',
        requestId: 'request', operationId: 'codebase.mr.close', catalogVersion: 'fixture', effect: 'write',
        accountFingerprint: 'sha256:account', source: 'local', resources: { repo: 'org/repo', mr: '1' },
        inputDigest: 'sha256:input', timestamp: new Date().toISOString(), executionIdentity: 'actor', actorOpenId: 'ou_actor',
      };
      const audit = new BytedcliBrokerAudit(auditRoot, fsyncSync, dataDir);
      await audit.append(record);
      await audit.append({ ...record, phase: 'result', outcome: 'completed', success: true });
      expect(readdirSync(join(auditRoot, 'records')).filter(name => name.endsWith('.json'))).toHaveLength(2);
    });
});

describe('pending creation markers on filesystems that strip mkdir sticky bits', () => {
  it('orders pending-child fsync, parent barrier and final 0700 fsync at every level', () => {
    const base = root();
    const created = [
      join(base, '.botmux'),
      join(base, '.botmux', 'host-authority'),
      join(base, '.botmux', 'host-authority', 'bytedcli-broker'),
      join(base, '.botmux', 'host-authority', 'bytedcli-broker', 'registry'),
    ];
    const leaf = created.at(-1)!, descriptors = new Map<number, string>();
    const pendingChildSyncs = new Set<string>(), parentBarriers = new Set<string>(), finalChildSyncs = new Set<string>();
    const openDirectory: typeof openSync = (path, flags, mode) => {
      const fd = openSync(path, flags, mode);
      descriptors.set(fd, String(path));
      return fd;
    };
    const sync = (fd: number) => {
      const target = descriptors.get(fd);
      for (const child of created) {
        if (!existsSync(child)) continue;
        const pending = hasPendingCreationMode(child);
        if (target === child && pending) pendingChildSyncs.add(child);
        if (target === dirname(child) && pending && pendingChildSyncs.has(child)) parentBarriers.add(child);
        if (target === child && (lstatSync(child).mode & 0o7777) === 0o700 && parentBarriers.has(child)) {
          finalChildSyncs.add(child);
        }
      }
      fsyncSync(fd);
    };

    expect(() => ensureBytedcliPrivateDirectory(leaf, sync, openDirectory, mkdirWithDarwinAccessPerms)).not.toThrow();

    for (const events of [pendingChildSyncs, parentBarriers, finalChildSyncs]) {
      expect([...events].sort()).toEqual([...created].sort());
    }
    for (const directory of created) expect(lstatSync(directory).mode & 0o7777).toBe(0o700);
  });

  it('retries marker and parent fsync failures in the required order', () => {
    const base = root(), child = join(base, 'new-private'), leaf = join(child, 'leaf');
    const descriptors = new Map<number, string>();
    let stage: 'marker' | 'parent' | 'none' = 'marker', markerReadyForParent = false;
    let markerAttempts = 0, parentBarrierAttempts = 0;
    const openDirectory: typeof openSync = (path, flags, mode) => {
      const fd = openSync(path, flags, mode);
      descriptors.set(fd, String(path));
      return fd;
    };
    const sync = (fd: number) => {
      const target = descriptors.get(fd);
      if (target === child && hasPendingCreationMode(child)) {
        markerAttempts++;
        if (stage === 'marker') throw new Error('injected marker fsync failure');
        markerReadyForParent = true;
      }
      if (target === base && existsSync(child) && hasPendingCreationMode(child) && markerReadyForParent) {
        parentBarrierAttempts++;
        if (stage === 'parent') throw new Error('injected parent barrier failure');
      }
      fsyncSync(fd);
    };
    const run = () => {
      markerReadyForParent = false;
      return ensureBytedcliPrivateDirectory(leaf, sync, openDirectory, mkdirWithDarwinAccessPerms);
    };

    expect(run).toThrow('injected marker fsync failure');
    expect(hasPendingCreationMode(child)).toBe(true);
    expect(parentBarrierAttempts).toBe(0);
    expect(existsSync(leaf)).toBe(false);

    stage = 'parent';
    expect(run).toThrow('injected parent barrier failure');
    expect(hasPendingCreationMode(child)).toBe(true);
    expect(existsSync(leaf)).toBe(false);

    stage = 'none';
    expect(run).not.toThrow();
    expect(markerAttempts).toBeGreaterThanOrEqual(3);
    expect(parentBarrierAttempts).toBeGreaterThanOrEqual(2);
    for (const directory of [child, leaf]) expect(lstatSync(directory).mode & 0o7777).toBe(0o700);
  });

  it('recovers an interruption before mkdir returns after parent permissions are revoked', () => {
    const base = root(), parent = join(base, 'writable-parent'), leaf = join(parent, 'private');
    mkdirSync(parent, { mode: 0o733 });
    chmodSync(parent, 0o733);
    traverseOnlyDirectories.push(parent);
    const interruptedMkdir = ((path: PathLike, options: { mode: number }) => {
      mkdirWithDarwinAccessPerms(path, options);
      chmodSync(parent, 0o111);
      throw injectedError('EIO');
    }) as typeof mkdirSync;

    expect(() => ensureBytedcliPrivateDirectory(leaf, fsyncSync, openSync, interruptedMkdir)).toThrow('EIO');
    expect(hasPendingCreationMode(leaf)).toBe(true);

    const retryOpen = openWithFault(path => {
      if (path === parent) throw injectedError('EACCES');
    });
    expect(() => ensureBytedcliPrivateDirectory(leaf, fsyncSync, retryOpen)).toThrow('EACCES');
    expect(lstatSync(leaf).mode & 0o7777).not.toBe(0o700);

    chmodSync(parent, 0o733);
    expect(() => ensureBytedcliPrivateDirectory(leaf)).not.toThrow();
    expect(lstatSync(leaf).mode & 0o7777).toBe(0o700);
  });

  it('re-barriers and finalizes a legacy 01700 pending directory in place', () => {
    const base = root(), parent = join(base, 'parent'), leaf = join(parent, 'private');
    mkdirSync(parent, { mode: 0o733 });
    mkdirSync(leaf, { mode: 0o700 });
    chmodSync(leaf, 0o1700); // Legacy on-disk pending encoding from #7079.
    const before = lstatSync(leaf);
    const deniedOpen = openWithFault(path => {
      if (path === parent) throw injectedError('EACCES');
    });
    expect(() => ensureBytedcliPrivateDirectory(leaf, fsyncSync, deniedOpen)).toThrow('EACCES');
    expect(lstatSync(leaf).mode & 0o7777).toBe(0o1700);

    expect(() => ensureBytedcliPrivateDirectory(leaf)).not.toThrow();
    const after = lstatSync(leaf);
    expect(after.mode & 0o7777).toBe(0o700);
    expect([after.dev, after.ino]).toEqual([before.dev, before.ino]);
  });

  it('creates and finalizes a new pending directory under a setgid parent (inherited 02500)', () => {
    const base = root(), parent = join(base, 'setgid-parent'), leaf = join(parent, 'private');
    mkdirSync(parent, { mode: 0o733 });
    chmodSync(parent, 0o2733);
    expect(() => ensureBytedcliPrivateDirectory(leaf)).not.toThrow();
    expect(lstatSync(leaf).mode & 0o7777).toBe(0o700);
  });

  it('finalizes a legacy 03700 pending directory inherited under a setgid parent in place', () => {
    const base = root(), parent = join(base, 'setgid-parent'), leaf = join(parent, 'private');
    mkdirSync(parent, { mode: 0o733 });
    chmodSync(parent, 0o2733);
    mkdirSync(leaf, { mode: 0o700 });
    chmodSync(leaf, 0o3700); // #7079 marker plus the setgid bit inherited from its parent.
    const before = lstatSync(leaf);
    expect(() => ensureBytedcliPrivateDirectory(leaf)).not.toThrow();
    const after = lstatSync(leaf);
    expect(after.mode & 0o7777).toBe(0o700);
    expect([after.dev, after.ino]).toEqual([before.dev, before.ino]);
  });
});

describe('private directory safety remains fail closed', () => {
  it('rejects a symlink ancestor even when its target is private', () => {
    const base = root(), target = join(base, 'actual'), linked = join(base, 'linked');
    mkdirSync(target, { mode: 0o700 });
    symlinkSync(target, linked);
    expect(() => ensureBytedcliPrivateDirectory(join(linked, 'private'))).toThrow('unsafe_private_root');
    expect(existsSync(join(target, 'private'))).toBe(false);
  });

  it('rejects a group/world-accessible private leaf', () => {
    const leaf = join(root(), 'private');
    mkdirSync(leaf, { mode: 0o755 });
    chmodSync(leaf, 0o755);
    expect(() => ensureBytedcliPrivateDirectory(leaf)).toThrow('unsafe_private_root');
  });

  it.skipIf(!process.getuid)('rejects a private leaf owned by another uid', () => {
    const leaf = join(root(), 'private');
    mkdirSync(leaf, { mode: 0o700 });
    const uid = process.getuid!();
    vi.spyOn(process, 'getuid').mockReturnValue(uid + 1);
    expect(() => ensureBytedcliPrivateDirectory(leaf)).toThrow('unsafe_private_root');
  });

  it('rejects an ancestor swapped to a symlink before a descendant mkdir', () => {
    const base = root(), ancestor = join(base, 'ancestor'), saved = join(base, 'saved');
    const replacement = join(base, 'replacement'), leaf = join(ancestor, 'child', 'private');
    mkdirSync(join(ancestor, 'child'), { recursive: true, mode: 0o700 });
    mkdirSync(join(replacement, 'child'), { recursive: true, mode: 0o700 });
    let ancestorOpens = 0, swapped = false;
    const openDirectory: typeof openSync = (path, flags, mode) => {
      const fd = openSync(path, flags, mode);
      if (String(path) === ancestor && ++ancestorOpens === 2) {
        // The second ancestor open follows validation of ancestor/child. Swap
        // after the real open so the next descendant lookup must revalidate it.
        renameSync(ancestor, saved);
        symlinkSync(replacement, ancestor);
        swapped = true;
      }
      return fd;
    };
    expect(() => ensureBytedcliPrivateDirectory(leaf, fsyncSync, openDirectory)).toThrow('unsafe_private_root');
    expect(swapped).toBe(true);
    expect(existsSync(join(replacement, 'child', 'private'))).toBe(false);
  });

  it('rejects a private leaf replaced between lstat and open', () => {
    const base = root(), leaf = join(base, 'private'), saved = join(base, 'saved'), replacement = join(base, 'replacement');
    mkdirSync(leaf, { mode: 0o700 });
    mkdirSync(replacement, { mode: 0o700 });
    let replaced = false;
    const descriptors = new Map<number, string>(), synced: string[] = [];
    const openWithReplacement = openWithFault(path => {
      if (path !== leaf || replaced) return;
      replaced = true;
      renameSync(leaf, saved);
      renameSync(replacement, leaf);
    });
    const recordingOpen: typeof openSync = (path, flags, mode) => {
      const fd = openWithReplacement(path, flags, mode);
      descriptors.set(fd, String(path));
      return fd;
    };
    const sync = (fd: number) => {
      const path = descriptors.get(fd);
      if (path) synced.push(path);
      fsyncSync(fd);
    };
    expect(() => ensureBytedcliPrivateDirectory(leaf, sync, recordingOpen)).toThrow('unsafe_private_root');
    expect(replaced).toBe(true);
    expect(synced).not.toContain(leaf);
  });
});
