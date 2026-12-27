import { afterEach, describe, expect, it } from 'vitest';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  antigravityAcpStateDir,
  antigravitySessionStateDir,
  antigravityTerminalStateDir,
  commitDetachedTokenLink,
  createFirstLinkBounded,
  parseLinuxProcStatGroupEntry,
  prepareAntigravityAcpState,
  prepareAntigravityTerminalState,
  reconcileUnifiedSessionFlag,
  recoverDetachedTokenBackup,
  syncAntigravityTerminalSharedLinks,
  withAntigravityAcpState,
} from '../src/services/antigravity-acp-state.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'agy-state-harden-'));
  roots.push(base);
  const home = join(base, 'home');
  const outside = join(base, 'outside');
  const shared = join(home, '.gemini', 'antigravity-cli');
  mkdirSync(join(shared, 'conversations'), { recursive: true });
  mkdirSync(join(shared, 'cache'), { recursive: true });
  mkdirSync(outside, { recursive: true });
  return { base, home, outside, shared };
}

function createConversationDb(dbPath: string, rowText = 'first'): void {
  const db = openDatabaseSyncOrThrow(dbPath);
  try {
    db.exec(`PRAGMA journal_mode=WAL; CREATE TABLE steps (text TEXT); INSERT INTO steps VALUES ('${rowText}')`);
  } finally {
    db.close();
  }
}

describe('antigravity-acp-state security & persistence hardening', () => {
  describe('forkSourceSessionId validation and .store-ready isolation boundary', () => {
    it.each(['../escape', 'a/b', 'a\\b', '..', ''])('rejects unsafe forkSourceSessionId: %j', forkSourceSessionId => {
      const { home, shared } = fixture();
      createConversationDb(join(shared, 'conversations', 'conv-1.db'), 'shared-row');
      const root = prepareAntigravityTerminalState({ home, sessionId: 'topic-ready' });
      expect(existsSync(join(root, '.store-ready'))).toBe(true);

      expect(() => prepareAntigravityTerminalState({
        home,
        sessionId: 'topic-ready',
        nativeSessionId: 'conv-1',
        forkSourceSessionId,
      })).toThrow('Invalid Antigravity fork source session identity');
      expect(existsSync(join(root, 'conversations', 'conv-1.db'))).toBe(false);
    });

    it('rejects self-fork when forkSourceSessionId matches sessionId', () => {
      const { home, shared } = fixture();
      createConversationDb(join(shared, 'conversations', 'conv-self.db'));
      prepareAntigravityTerminalState({ home, sessionId: 'topic-self' });

      expect(() => prepareAntigravityTerminalState({
        home,
        sessionId: 'topic-self',
        nativeSessionId: 'conv-self',
        forkSourceSessionId: 'topic-self',
      })).toThrow('Invalid Antigravity fork source session identity');
    });

    it('blocks an already .store-ready topic from falling back to global shared via an unisolated forkSourceSessionId', () => {
      const { home, shared } = fixture();
      createConversationDb(join(shared, 'conversations', 'global-conv.db'), 'global-secret');
      const root = prepareAntigravityTerminalState({ home, sessionId: 'already-isolated' });
      expect(existsSync(join(root, '.store-ready'))).toBe(true);

      expect(() => prepareAntigravityTerminalState({
        home,
        sessionId: 'already-isolated',
        nativeSessionId: 'global-conv',
        forkSourceSessionId: 'nonexistent-parent-topic',
      })).toThrow(/stale global history/);
      expect(existsSync(join(root, 'conversations', 'global-conv.db'))).toBe(false);
    });

    it('preserves cold fork from a pre-isolation parent into a fresh child and isolated parent fork', () => {
      const { home, shared } = fixture();
      createConversationDb(join(shared, 'conversations', 'legacy-parent-conv.db'), 'legacy-parent-data');

      // Fresh child (no .store-ready yet) can cold-fork from a pre-isolation parent.
      const freshChild = prepareAntigravityTerminalState({
        home,
        sessionId: 'fresh-child',
        nativeSessionId: 'legacy-parent-conv',
        forkSourceSessionId: 'pre-isolation-parent',
      });
      expect(existsSync(join(freshChild, 'conversations', 'legacy-parent-conv.db'))).toBe(true);

      // An already-ready child can still fork from an isolated parent (sourceRoot !== shared).
      const readyChild = prepareAntigravityTerminalState({ home, sessionId: 'ready-child' });
      prepareAntigravityTerminalState({
        home,
        sessionId: 'ready-child',
        nativeSessionId: 'legacy-parent-conv',
        forkSourceSessionId: 'fresh-child',
      });
      expect(existsSync(join(readyChild, 'conversations', 'legacy-parent-conv.db'))).toBe(true);
    });
  });

  describe('symlink escape & SQLite sidecar protection in prepare and import', () => {
    it('refuses import when root/brain is a symlink to an external directory without mutating external files', () => {
      const { home, outside, shared } = fixture();
      createConversationDb(join(shared, 'conversations', 'conv-a.db'));
      const srcBrain = join(shared, 'brain', 'conv-a');
      mkdirSync(srcBrain, { recursive: true });
      writeFileSync(join(srcBrain, 'note.txt'), 'imported');

      const victimDir = join(outside, 'victim-brain');
      mkdirSync(join(victimDir, 'conv-a'), { recursive: true });
      writeFileSync(join(victimDir, 'conv-a', 'precious.txt'), 'do-not-delete');

      const root = antigravityAcpStateDir('topic-brain-link', home);
      mkdirSync(root, { recursive: true });
      symlinkSync(victimDir, join(root, 'brain'));

      expect(() => prepareAntigravityAcpState({
        home,
        sessionId: 'topic-brain-link',
        nativeSessionId: 'conv-a',
      })).toThrow(/brain|symlink/i);
      expect(readFileSync(join(victimDir, 'conv-a', 'precious.txt'), 'utf8')).toBe('do-not-delete');
    });

    it('refuses import when root/conversations is a symlink to an external directory', () => {
      const { home, outside, shared } = fixture();
      createConversationDb(join(shared, 'conversations', 'conv-b.db'));
      const extConv = join(outside, 'ext-conversations');
      mkdirSync(extConv, { recursive: true });

      const root = antigravityTerminalStateDir('topic-conv-link', home);
      mkdirSync(root, { recursive: true });
      symlinkSync(extConv, join(root, 'conversations'));

      expect(() => prepareAntigravityTerminalState({
        home,
        sessionId: 'topic-conv-link',
        nativeSessionId: 'conv-b',
      })).toThrow(/conversations|symlink/i);
      expect(readdirSync(extConv)).toEqual([]);
    });

    it('refuses import when source DB or its SQLite sidecar (-wal/-shm/-journal) is a symlink', () => {
      for (const mode of ['db', '-wal', '-shm', '-journal'] as const) {
        const { home, outside, shared } = fixture();
        const extFile = join(outside, 'secret.bin');
        writeFileSync(extFile, 'external-data');
        const sourceDb = join(shared, 'conversations', 'conv-sidecar.db');
        if (mode === 'db') {
          createConversationDb(join(outside, 'real.db'));
          symlinkSync(join(outside, 'real.db'), sourceDb);
        } else {
          createConversationDb(sourceDb);
          const sidecar = `${sourceDb}${mode}`;
          rmSync(sidecar, { force: true });
          symlinkSync(extFile, sidecar);
        }

        expect(() => prepareAntigravityAcpState({
          home,
          sessionId: `topic-src-${mode.replace('-', '')}`,
          nativeSessionId: 'conv-sidecar',
        })).toThrow(/symlink|non-regular/i);
      }
    });

    it('refuses import when sourceRoot/brain/<id> contains a nested symlink to an external file', () => {
      const { home, outside, shared } = fixture();
      createConversationDb(join(shared, 'conversations', 'conv-nest.db'));
      const secret = join(outside, 'host-secret.txt');
      writeFileSync(secret, 'TOP_SECRET');
      const nestedDir = join(shared, 'brain', 'conv-nest', 'nested');
      mkdirSync(nestedDir, { recursive: true });
      symlinkSync(secret, join(nestedDir, 'escape.txt'));

      const root = antigravityTerminalStateDir('topic-nest', home);
      expect(() => prepareAntigravityTerminalState({
        home,
        sessionId: 'topic-nest',
        nativeSessionId: 'conv-nest',
      })).toThrow(/brain|symlink/i);
      expect(existsSync(join(root, 'brain', 'conv-nest'))).toBe(false);
      expect(existsSync(join(root, 'conversations', 'conv-nest.db'))).toBe(false);
    });

    it('fails closed when .store-ready is a dangling symlink, live symlink, or directory in both ACP and terminal prepare', () => {
      for (const kind of ['dangling', 'live', 'dir'] as const) {
        const { home, outside, shared } = fixture();
        createConversationDb(join(shared, 'conversations', 'conv-r.db'));
        const liveFile = join(outside, 'ready-file');
        writeFileSync(liveFile, '1\n');

        for (const [mode, dirFn, prepareFn] of [
          ['acp', antigravityAcpStateDir, prepareAntigravityAcpState],
          ['terminal', antigravityTerminalStateDir, prepareAntigravityTerminalState],
        ] as const) {
          const sid = `ready-${mode}-${kind}`;
          const root = dirFn(sid, home);
          mkdirSync(root, { recursive: true });
          const marker = join(root, '.store-ready');
          if (kind === 'dangling') symlinkSync(join(outside, 'missing-target'), marker);
          else if (kind === 'live') symlinkSync(liveFile, marker);
          else mkdirSync(marker);

          expect(() => prepareFn({ home, sessionId: sid, nativeSessionId: 'conv-r' })).toThrow(/store ready marker|symlink/i);
          expect(existsSync(join(root, 'conversations', 'conv-r.db'))).toBe(false);
          // antigravitySessionStateDir must not trust symlink/directory .store-ready.
          expect(antigravitySessionStateDir(sid, home)).toBe(shared);
        }
      }
    });

    it('fails closed when an already-present isolated conversation DB or its sidecar is a symlink', () => {
      const { home, outside } = fixture();
      const extDb = join(outside, 'ext.db');
      createConversationDb(extDb);

      const acpRoot = prepareAntigravityAcpState({ home, sessionId: 'iso-db-link' });
      mkdirSync(join(acpRoot, 'conversations'), { recursive: true });
      symlinkSync(extDb, join(acpRoot, 'conversations', 'conv-x.db'));
      expect(() => prepareAntigravityAcpState({
        home,
        sessionId: 'iso-db-link',
        nativeSessionId: 'conv-x',
      })).toThrow(/isolated conversation|symlink/i);

      const termRoot = prepareAntigravityTerminalState({ home, sessionId: 'iso-wal-link' });
      mkdirSync(join(termRoot, 'conversations'), { recursive: true });
      const termDb = join(termRoot, 'conversations', 'conv-y.db');
      createConversationDb(termDb);
      rmSync(`${termDb}-wal`, { force: true });
      symlinkSync(join(outside, 'wal-target'), `${termDb}-wal`);
      expect(() => prepareAntigravityTerminalState({
        home,
        sessionId: 'iso-wal-link',
        nativeSessionId: 'conv-y',
      })).toThrow(/isolated conversation|symlink/i);
    });
  });

  describe('commitDetachedTokenLink and recoverDetachedTokenBackup hardening', () => {
    it('preserves a foreign symlink at target even when it points to the pinned regular inode', () => {
      const { home, outside } = fixture();
      const source = join(home, 'host-token');
      const foreignReal = join(outside, 'user-custom-token');
      const target = join(home, 'isolated-token');
      const backup = join(home, '.isolated-token.backup-11111111-1111-4111-8111-111111111111');
      writeFileSync(source, 'host-token-content');
      writeFileSync(foreignReal, 'custom-user-token');
      symlinkSync(foreignReal, target);

      // Pinned dev/ino deliberately match the symlink destination (simulating stat vs lstat confusion).
      const destStat = statSync(foreignReal);
      const outcomePinned = commitDetachedTokenLink({
        source,
        target,
        backup,
        linkTarget: 'host-token',
        pinned: { dev: destStat.dev, ino: destStat.ino },
      });
      expect(outcomePinned).toBe('aborted');
      expect(lstatSync(target).isSymbolicLink()).toBe(true);
      expect(readlinkSync(target)).toBe(foreignReal);
      expect(existsSync(backup)).toBe(false);

      // Also without pinned: a foreign symlink must still be restored and aborted.
      const outcomeUnpinned = commitDetachedTokenLink({
        source,
        target,
        backup,
        linkTarget: 'host-token',
      });
      expect(outcomeUnpinned).toBe('aborted');
      expect(lstatSync(target).isSymbolicLink()).toBe(true);
      expect(readlinkSync(target)).toBe(foreignReal);
      expect(existsSync(backup)).toBe(false);
    });

    it('rejects unsafe filenames with path separators or traversal in recoverDetachedTokenBackup', () => {
      const { home } = fixture();
      for (const bad of ['', '.', '..', '../token', 'sub/token', 'sub\\token']) {
        expect(() => recoverDetachedTokenBackup(home, bad)).toThrow(/Invalid Antigravity token filename/);
      }
    });

    it('fails closed on non-ENOENT readdir/lstat errors in recoverDetachedTokenBackup', () => {
      const { home } = fixture();
      const file = 'antigravity-oauth-token';
      const backupName = `.${file}.backup-11111111-1111-4111-8111-111111111111`;

      const eacces = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      expect(() => recoverDetachedTokenBackup(home, file, {
        readdir: (() => { throw eacces; }) as unknown as typeof readdirSync,
      })).toThrow(/EACCES/);

      const eio = Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
      expect(() => recoverDetachedTokenBackup(home, file, {
        readdir: (() => [backupName]) as unknown as typeof readdirSync,
        lstat: (() => { throw eio; }) as unknown as typeof lstatSync,
      })).toThrow(/EIO/);

      // ENOENT still returns 'none'.
      const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      expect(recoverDetachedTokenBackup(home, file, {
        readdir: (() => { throw enoent; }) as unknown as typeof readdirSync,
      })).toBe('none');
      expect(recoverDetachedTokenBackup(home, file, {
        readdir: (() => [backupName]) as unknown as typeof readdirSync,
        lstat: (() => { throw enoent; }) as unknown as typeof lstatSync,
      })).toBe('none');
    });
  });

  describe('withAntigravityAcpState monotonic session binding and fail-closed lease', () => {
    it('enforces monotonic session binding on initial creation and refuses rebinding to a different ID', async () => {
      const { home } = fixture();
      const root = antigravityAcpStateDir('topic-mono', home);
      const savedPath = join(root, 'native-session.json');

      await withAntigravityAcpState(
        { sessionId: 'topic-mono', home, signal: new AbortController().signal },
        async (_name, _beforeStart, session) => {
          expect(session.nativeSessionId).toBeUndefined();
          session.onSession('conv-a');
          // Repeating the same ID is idempotent.
          session.onSession('conv-a');
          // Rebinding to a different ID in the same turn must fail closed.
          expect(() => session.onSession('conv-b')).toThrow('Invalid Antigravity native session identity');
        },
      );

      expect(JSON.parse(readFileSync(savedPath, 'utf8'))).toEqual({
        sessionId: 'topic-mono',
        nativeSessionId: 'conv-a',
      });
    });

    it('rejects invalid PIDs and conflicting PID overwrites in beforeStart', async () => {
      const { home } = fixture();
      const root = antigravityAcpStateDir('topic-bad-pid', home);
      const marker = join(root, 'native-owner.json');

      await withAntigravityAcpState(
        { sessionId: 'topic-bad-pid', home, signal: new AbortController().signal },
        async (_name, beforeStart) => {
          for (const badPid of [0, -1, 1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
            expect(() => beforeStart(badPid)).toThrow('Invalid Antigravity native process lease');
          }
          expect(existsSync(marker)).toBe(false);

          beforeStart(process.pid);
          expect(JSON.parse(readFileSync(marker, 'utf8')).pid).toBe(process.pid);
          // Same PID is idempotent; different PID while lease is held is rejected.
          beforeStart(process.pid);
          expect(() => beforeStart(process.pid + 1)).toThrow('Invalid Antigravity native process lease');
          expect(JSON.parse(readFileSync(marker, 'utf8')).pid).toBe(process.pid);
        },
      );
      expect(existsSync(marker)).toBe(false);
    });

    it.each([
      ['dangling-symlink'],
      ['live-symlink'],
      ['directory'],
      ['truncated-json'],
      ['json-null'],
      ['json-array'],
      ['empty-start'],
      ['whitespace-start'],
      ['non-string-start'],
    ] as const)('fails closed when native-owner.json is malformed (%s)', async variant => {
      const { home, outside } = fixture();
      const sid = `lease-${variant}`;
      const root = antigravityAcpStateDir(sid, home);
      mkdirSync(root, { recursive: true });
      const marker = join(root, 'native-owner.json');

      if (variant === 'dangling-symlink') {
        symlinkSync(join(outside, 'missing-lease.json'), marker);
      } else if (variant === 'live-symlink') {
        const ext = join(outside, 'valid-lease.json');
        writeFileSync(ext, JSON.stringify({ pid: 999999 }));
        symlinkSync(ext, marker);
      } else if (variant === 'directory') {
        mkdirSync(marker);
      } else if (variant === 'truncated-json') {
        writeFileSync(marker, '{"pid":');
      } else if (variant === 'json-null') {
        writeFileSync(marker, 'null');
      } else if (variant === 'json-array') {
        writeFileSync(marker, '[]');
      } else if (variant === 'empty-start') {
        writeFileSync(marker, JSON.stringify({ pid: process.pid, start: '' }));
      } else if (variant === 'whitespace-start') {
        writeFileSync(marker, JSON.stringify({ pid: process.pid, start: '   ' }));
      } else {
        writeFileSync(marker, JSON.stringify({ pid: process.pid, start: 12345 }));
      }

      let ran = false;
      await expect(withAntigravityAcpState(
        { sessionId: sid, home, signal: new AbortController().signal },
        async () => { ran = true; },
      )).rejects.toThrow('Invalid Antigravity native process lease');
      expect(ran).toBe(false);
    });
  });

  describe('recoverNativeSession fail-closed & Linux /proc/<pid>/stat parsing', () => {
    it.each([
      ['dangling-symlink'],
      ['live-symlink'],
      ['truncated-json'],
      ['json-null'],
      ['json-array'],
    ] as const)('fails closed when native-session.json is tampered (%s) even if supplied ID is given', async variant => {
      const { home, outside } = fixture();
      const sid = `saved-${variant}`;
      const root = antigravityAcpStateDir(sid, home);
      mkdirSync(root, { recursive: true });
      const saved = join(root, 'native-session.json');

      if (variant === 'dangling-symlink') {
        symlinkSync(join(outside, 'gone.json'), saved);
      } else if (variant === 'live-symlink') {
        const ext = join(outside, 'ext-saved.json');
        writeFileSync(ext, JSON.stringify({ sessionId: sid, nativeSessionId: 'conv-ext' }));
        symlinkSync(ext, saved);
      } else if (variant === 'truncated-json') {
        writeFileSync(saved, '{"sessionId":');
      } else if (variant === 'json-null') {
        writeFileSync(saved, 'null');
      } else {
        writeFileSync(saved, '[]');
      }

      await expect(withAntigravityAcpState(
        { sessionId: sid, nativeSessionId: 'conv-ext', home, signal: new AbortController().signal },
        async () => {},
      )).rejects.toThrow('Antigravity saved native session identity differs');
    });

    it.each([
      ['dangling-symlink'],
      ['truncated-json'],
      ['json-null'],
    ] as const)('fails closed when session-new-pending.json is tampered (%s)', async variant => {
      const { home, outside } = fixture();
      const sid = `pending-${variant}`;
      const root = antigravityAcpStateDir(sid, home);
      mkdirSync(root, { recursive: true });
      const pending = join(root, 'session-new-pending.json');

      if (variant === 'dangling-symlink') {
        symlinkSync(join(outside, 'gone-pending.json'), pending);
      } else if (variant === 'truncated-json') {
        writeFileSync(pending, '{bad');
      } else {
        writeFileSync(pending, 'null');
      }

      await expect(withAntigravityAcpState(
        { sessionId: sid, home, signal: new AbortController().signal },
        async () => {},
      )).rejects.toThrow('Invalid Antigravity pending session ownership');
    });

    it('rejects pending recovery when conversations is a symlink or pending DB has a symlink sidecar', async () => {
      // Case 1: conversations directory is a symlink to external dir.
      {
        const { home, outside } = fixture();
        const sid = 'pending-conv-link';
        const root = antigravityAcpStateDir(sid, home);
        mkdirSync(root, { recursive: true });
        writeFileSync(join(root, 'session-new-pending.json'), JSON.stringify({ sessionId: sid }));
        const extConv = join(outside, 'ext-conv');
        mkdirSync(extConv, { recursive: true });
        createConversationDb(join(extConv, 'conv-ext.db'));
        symlinkSync(extConv, join(root, 'conversations'));

        await expect(withAntigravityAcpState(
          { sessionId: sid, home, signal: new AbortController().signal },
          async () => {},
        )).rejects.toThrow('Invalid Antigravity pending native session');
      }

      // Case 2: pending DB has a symlink -wal sidecar.
      {
        const { home, outside } = fixture();
        const sid = 'pending-wal-link';
        const root = antigravityAcpStateDir(sid, home);
        mkdirSync(join(root, 'conversations'), { recursive: true });
        writeFileSync(join(root, 'session-new-pending.json'), JSON.stringify({ sessionId: sid }));
        const dbPath = join(root, 'conversations', 'conv-p.db');
        createConversationDb(dbPath);
        rmSync(`${dbPath}-wal`, { force: true });
        symlinkSync(join(outside, 'target-wal'), `${dbPath}-wal`);

        await expect(withAntigravityAcpState(
          { sessionId: sid, home, signal: new AbortController().signal },
          async () => {},
        )).rejects.toThrow('Invalid Antigravity pending native session');
      }
    });

    it('parses valid Linux /proc/<pid>/stat lines and fails closed on truncated/malformed input', () => {
      expect(parseLinuxProcStatGroupEntry('1234 (node) S 100 1234 1234 0 -1')).toEqual({ state: 'S', pgid: 1234 });
      expect(parseLinuxProcStatGroupEntry('99 (my (weird) proc) Z 1 555 555')).toEqual({ state: 'Z', pgid: 555 });
      // Missing ')' -> truncated stat line must fail closed.
      expect(parseLinuxProcStatGroupEntry('1234 (truncated S 100 1234')).toBeUndefined();
      // Missing space after ')' -> malformed.
      expect(parseLinuxProcStatGroupEntry('1234 (node)S 100 1234')).toBeUndefined();
      // Too few fields.
      expect(parseLinuxProcStatGroupEntry('1234 (node) S 100')).toBeUndefined();
      // Non-numeric PGID.
      expect(parseLinuxProcStatGroupEntry('1234 (node) S 100 -5')).toBeUndefined();
      expect(parseLinuxProcStatGroupEntry('1234 (node) S 100 abc')).toBeUndefined();
      // Invalid process state token.
      expect(parseLinuxProcStatGroupEntry('1234 (node) 99 100 1234')).toBeUndefined();
    });
  });

  describe('reconcileUnifiedSessionFlag race, TUI cache link safety, and createFirstLinkBounded bounds', () => {
    it('does not unlink a foreign symlink that raced into flagTarget between initial lstat and verification', () => {
      const { home, outside } = fixture();
      const emptyExternal = join(outside, 'empty-external-flag');
      writeFileSync(emptyExternal, '');
      const flagTarget = join(home, 'antigravity-oauth-token-unified-session');
      writeFileSync(flagTarget, '');

      let lstatCalls = 0;
      let unlinkCalled = false;
      reconcileUnifiedSessionFlag(home, false, {
        lstat: ((p: string) => {
          lstatCalls += 1;
          const st = lstatSync(p);
          if (lstatCalls === 1) {
            // Simulate concurrent replacement with a symlink pointing to an empty external file.
            unlinkSync(p);
            symlinkSync(emptyExternal, p);
          }
          return st;
        }) as typeof lstatSync,
        unlink: ((p: string) => {
          unlinkCalled = true;
          return unlinkSync(p);
        }) as typeof unlinkSync,
      });

      expect(unlinkCalled).toBe(false);
      expect(lstatSync(flagTarget).isSymbolicLink()).toBe(true);
      expect(readlinkSync(flagTarget)).toBe(emptyExternal);
    });

    it('rejects symlinked root/cache in terminal prepare and sync without writing into the external target', () => {
      const { home, outside, shared } = fixture();
      writeFileSync(join(shared, 'cache', 'onboarding.json'), '{"onboardingComplete":true}');
      const extCache = join(outside, 'ext-cache');
      mkdirSync(extCache, { recursive: true });

      const root = antigravityTerminalStateDir('topic-cache-link', home);
      mkdirSync(root, { recursive: true });
      symlinkSync(extCache, join(root, 'cache'));

      expect(() => prepareAntigravityTerminalState({ home, sessionId: 'topic-cache-link' })).toThrow(/cache|symlink/i);
      expect(readdirSync(extCache)).toEqual([]);

      expect(() => syncAntigravityTerminalSharedLinks(root, home)).toThrow(/cache|symlink/i);
      expect(readdirSync(extCache)).toEqual([]);
    });

    it('skips non-regular shared/cache entries without failing or linking directories', () => {
      const { home, shared } = fixture();
      mkdirSync(join(shared, 'cache', 'onboarding.json'), { recursive: true });
      writeFileSync(join(shared, 'cache', 'default_project_id.txt'), 'proj-1');

      const root = prepareAntigravityTerminalState({ home, sessionId: 'topic-cache-dir' });
      expect(existsSync(join(root, 'cache', 'onboarding.json'))).toBe(false);
      expect(lstatSync(join(root, 'cache', 'default_project_id.txt')).isSymbolicLink()).toBe(true);
    });

    it('validates maxAttempts bounds and uses injected ops.lstat on the final probe in createFirstLinkBounded', () => {
      const { home } = fixture();
      const realExistingFile = join(home, 'already-on-disk');
      writeFileSync(realExistingFile, 'real-disk-file');

      for (const badMax of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(() => createFirstLinkBounded(realExistingFile, '../../tok', badMax)).toThrow(RangeError);
      }

      // Even though realExistingFile exists on disk, injected ops.lstat returning ENOENT must
      // govern the final probe (no bypass to real fs lstatSync).
      const eexist = Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
      const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      let lstatCount = 0;
      const failed = createFirstLinkBounded(realExistingFile, '../../tok', 2, {
        symlink: () => { throw eexist; },
        lstat: () => {
          lstatCount += 1;
          throw enoent;
        },
      });
      expect(failed.kind).toBe('failed');
      // 2 attempt probes + 1 final probe = 3 calls to injected ops.lstat.
      expect(lstatCount).toBe(3);

      // Non-ENOENT errors on the final probe must propagate instead of silently returning failed.
      const eacces = Object.assign(new Error('EACCES'), { code: 'EACCES' });
      let calls = 0;
      expect(() => createFirstLinkBounded(realExistingFile, '../../tok', 1, {
        symlink: () => { throw eexist; },
        lstat: (): Stats => {
          calls += 1;
          if (calls === 1) throw enoent;
          throw eacces;
        },
      })).toThrow(/EACCES/);
    });
  });
});
