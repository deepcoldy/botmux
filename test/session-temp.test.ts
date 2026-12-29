import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, readlinkSync, renameSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { spawnSyncTsEvalWithRepoImports } from './helpers/ts-runner.js';
import {
  applySessionTempEnv,
  cleanupSessionTempDir,
  cleanupSessionTempDirAfterExit,
  ensureSessionTempDir,
  scrubSessionTempEnv,
  sessionTempDir,
  sessionTempCacheRoot,
  sessionTempRootForSession,
  sweepOrphanSessionTempDirs,
  withSessionTempClaimLock,
  withSessionTempClaimLockAsync,
} from '../src/core/session-temp.js';
import { defaultSessionTempCacheRoot } from '../src/core/session-temp-config.js';
import { invalidateGlobalConfigCache, mergeGlobalConfig, readGlobalConfig } from '../src/global-config.js';
import { buildBotmuxEnvAssignments } from '../src/adapters/backend/tmux-backend.js';
import { tmuxEnv } from '../src/setup/ensure-tmux.js';
import {
  tryAcquireDirLeaseLockOnce,
  tryReclaimStaleDirLeaseLock,
} from '../src/utils/dir-lease-lock.js';

const roots: string[] = [];

function dataDir(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-session-temp-')));
  roots.push(root);
  return join(root, 'data');
}

beforeEach(() => { vi.stubEnv('HOME', dataDir()); });

function writeSessionTempConfig(config: Record<string, unknown>): void {
  const path = join(homedir(), '.botmux', 'config.json');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(config));
  invalidateGlobalConfigCache();
}

afterEach(() => {
  // Remove only the alias owned by this test HOME; never the shared uid parent.
  if (process.getuid) {
    try {
    const alias = dirname(dirname(sessionTempDir('/unused', 'unused')));
    const expected = new Set([resolve(sessionTempCacheRoot()), resolve(defaultSessionTempCacheRoot())]);
    if (expected.has(readlinkSync(alias))) unlinkSync(alias);
  } catch { /* this test never created a readable alias / valid root */ }
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
  invalidateGlobalConfigCache();
});

describe('session temp', () => {
  it('creates stable per-session scratch in the user cache tree', () => {
    const data = dataDir();
    const path = ensureSessionTempDir(data, 'session-123');
    roots.push(dirname(path));
    expect(realpathSync(path).startsWith(realpathSync(join(homedir(), '.cache', 'botmux', 'session-tmp')))).toBe(true);
    expect(path).toBe(sessionTempDir(data, 'session-123'));
    expect(existsSync(path)).toBe(true);

    const env: NodeJS.ProcessEnv = {};
    applySessionTempEnv(env, path);
    expect(env).toMatchObject({ TMPDIR: path, TMP: path, TEMP: path });
  });

  it('keeps explicit use of the current short root equivalent to the default layout', () => {
    const data = dataDir();
    const expected = sessionTempDir(data, 'explicit-current-root');
    const shortRoot = dirname(dirname(expected));
    const path = ensureSessionTempDir(data, 'explicit-current-root', shortRoot);
    expect(path).toBe(expected);
    expect(realpathSync(path).startsWith(realpathSync(defaultSessionTempCacheRoot()))).toBe(true);
  });

  it('hashes unsafe session ids instead of permitting traversal', () => {
    const data = dataDir();
    const path = sessionTempDir(data, '../../escape');
    expect(path).not.toContain('escape');
  });

  it.skipIf(!process.getuid)('binds a Chrome-shaped socket with a long HOME while keeping artifacts on the cache filesystem', async () => {
    const home = join(dataDir(), 'a-very-long-user-home-component'.repeat(4));
    roots.push(dirname(home));
    vi.stubEnv('HOME', home);
    const data = dataDir();
    const path = ensureSessionTempDir(data, '6c255026-e993-495d-80ec-85d2c3c440dc');
    const alias = dirname(dirname(path));
    roots.push(alias);
    const socket = join(path, 'com.google.Chrome.XXXXXX', 'SingletonSocket');
    mkdirSync(dirname(socket));
    expect(Buffer.byteLength(socket)).toBeLessThan(104);
    writeFileSync(join(path, 'artifact'), 'disk-backed');
    const cache = join(home, '.cache', 'botmux', 'session-tmp');
    expect(realpathSync(path).startsWith(realpathSync(cache))).toBe(true);
    expect(readFileSync(join(realpathSync(path), 'artifact'), 'utf8')).toBe('disk-backed');
    const server = createServer();
    try {
      await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(socket, resolve); });
    } finally {
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it.skipIf(!process.getuid)('rejects a substituted short alias instead of writing into another tree', () => {
    const home = dataDir();
    vi.stubEnv('HOME', home);
    const data = dataDir();
    const path = ensureSessionTempDir(data, 'one');
    const alias = dirname(dirname(path));
    roots.push(alias);
    unlinkSync(alias);
    const other = dataDir();
    mkdirSync(other, { recursive: true });
    symlinkSync(other, alias);
    expect(() => ensureSessionTempDir(data, 'two')).toThrow(/does not point to its cache/);
    expect(readdirSync(other)).toEqual([]);
  });

  it.skipIf(!process.getuid)('pins sweep deletion to the backing tree if the alias is changed during the process probe', async () => {
    vi.stubEnv('HOME', dataDir());
    const data = dataDir();
    const path = ensureSessionTempDir(data, 'closed');
    const physical = realpathSync(path);
    const alias = dirname(dirname(path));
    roots.push(alias);
    const foreign = dataDir();
    const foreignSession = join(foreign, ...path.slice(alias.length + 1).split('/'));
    mkdirSync(foreignSession, { recursive: true });
    writeFileSync(join(foreignSession, 'artifact'), 'foreign');
    const removed = await sweepOrphanSessionTempDirs(data, new Set(), {
      now: Date.now() + 600_000,
      liveReferences: async () => {
        unlinkSync(alias);
        symlinkSync(foreign, alias);
        return new Set();
      },
    });
    expect(removed).toContain(physical);
    expect(existsSync(physical)).toBe(false);
    expect(readFileSync(join(foreignSession, 'artifact'), 'utf8')).toBe('foreign');
  });

  it.skipIf(!process.getuid).each(['short', 'cache', 'lexical-cache'] as const)('keeps live scratch referenced through the %s spelling', async spelling => {
    const physicalHome = dataDir();
    mkdirSync(physicalHome, { recursive: true });
    const lexicalHome = dataDir();
    symlinkSync(physicalHome, lexicalHome);
    vi.stubEnv('HOME', lexicalHome);
    const data = dataDir();
    const path = ensureSessionTempDir(data, 'running');
    const alias = dirname(dirname(path));
    roots.push(alias);
    const cachePath = join(homedir(), '.cache', 'botmux', 'session-tmp', path.slice(alias.length + 1));
    writeFileSync(join(path, 'artifact'), 'live');
    const livePath = spelling === 'short' ? path : spelling === 'cache' ? realpathSync(path) : cachePath;
    const removed = await sweepOrphanSessionTempDirs(data, new Set(), {
      now: Date.now() + 600_000,
      liveReferences: async paths => {
        expect(paths).toContain(livePath);
        return new Set([livePath]);
      },
    });
    expect(removed).toEqual([]);
    expect(readFileSync(join(path, 'artifact'), 'utf8')).toBe('live');
  });

  it.skipIf(!process.getuid).each(['before', 'during'])('pins close cleanup to its cache when the alias is retargeted %s removal', async timing => {
    const data = dataDir();
    const path = ensureSessionTempDir(data, 'closing');
    const physical = realpathSync(path);
    const alias = dirname(dirname(path));
    roots.push(alias);
    const foreign = dataDir();
    const foreignSession = join(foreign, path.slice(alias.length + 1));
    mkdirSync(foreignSession, { recursive: true });
    writeFileSync(join(foreignSession, 'artifact'), 'foreign');
    const legacyProfile = createHash('sha256').update(resolve(data)).digest('hex').slice(0, 16);
    const foreignLegacy = join(foreign, legacyProfile, 'closing');
    mkdirSync(foreignLegacy, { recursive: true });
    writeFileSync(join(foreignLegacy, 'artifact'), 'foreign-legacy');
    const retarget = () => { unlinkSync(alias); symlinkSync(foreign, alias); };
    if (timing === 'before') retarget();
    const pending = cleanupSessionTempDir(data, 'closing');
    if (timing === 'during') retarget();
    await pending;
    expect(readFileSync(join(foreignLegacy, 'artifact'), 'utf8')).toBe('foreign-legacy');
    expect(existsSync(physical)).toBe(false);
    expect(readFileSync(join(foreignSession, 'artifact'), 'utf8')).toBe('foreign');
  });

  it('also retires scratch left in the pre-shortening layout', async () => {
    const data = dataDir();
    const sessionId = '6c255026-e993-495d-80ec-85d2c3c440dc';
    const profile = createHash('sha256').update(resolve(data)).digest('hex').slice(0, 16);
    const legacy = join(homedir(), '.cache', 'botmux', 'session-tmp', profile, sessionId);
    roots.push(dirname(legacy));
    mkdirSync(legacy, { recursive: true });
    writeFileSync(join(legacy, 'artifact'), 'x');
    await cleanupSessionTempDir(data, sessionId);
    expect(existsSync(legacy)).toBe(false);
  });

  it.skipIf(!process.getuid)('uses a configured backing root with its own alias and scrubs both spellings', () => {
    const custom = join(dataDir(), 'data-disk', 'session-tmp');
    mkdirSync(custom, { recursive: true, mode: 0o700 });
    writeSessionTempConfig({ sessionTmpRoot: custom });
    const data = dataDir();

    const path = ensureSessionTempDir(data, 'custom-root');
    const alias = dirname(dirname(path));
    roots.push(alias);
    const expectedAlias = join('/tmp', `bm${process.getuid!()}`,
      createHash('sha256').update(resolve(custom)).digest('hex').slice(0, 8));
    expect(alias).toBe(expectedAlias);
    expect(readlinkSync(alias)).toBe(resolve(custom));
    writeFileSync(join(path, 'artifact'), 'data-disk');
    expect(readFileSync(join(custom, ...path.slice(alias.length + 1).split('/'), 'artifact'), 'utf8')).toBe('data-disk');
    expect(sessionTempCacheRoot()).toBe(resolve(custom));
    // The first use installed the marker; a now-nonempty dedicated root remains valid.
    expect(ensureSessionTempDir(data, 'custom-root-second')).toBe(sessionTempDir(data, 'custom-root-second'));

    for (const candidate of [path, realpathSync(path)]) {
      const env = { TMPDIR: candidate, TMP: candidate, TEMP: candidate };
      scrubSessionTempEnv(env);
      expect(env).toEqual({});
    }
  });

  it('pins an existing tree or warm reattach without trapping a cold resume forever', () => {
    const data = dataDir();
    const firstCustom = join(dataDir(), 'root-a');
    const secondCustom = join(dataDir(), 'root-b');
    expect(sessionTempRootForSession(data, 'legacy-default', undefined, undefined)).toBeUndefined();
    ensureSessionTempDir(data, 'existing-default', defaultSessionTempCacheRoot());
    expect(sessionTempRootForSession(data, 'existing-default', undefined, firstCustom)).toBe(resolve(defaultSessionTempCacheRoot()));
    expect(sessionTempRootForSession(data, 'new-custom', undefined, firstCustom)).toBe(resolve(firstCustom));
    ensureSessionTempDir(data, 'new-custom', firstCustom);
    expect(sessionTempRootForSession(data, 'new-custom', firstCustom, secondCustom)).toBe(resolve(firstCustom));
    expect(sessionTempRootForSession(data, 'warm-missing', firstCustom, secondCustom, { preserveMissingPin: true })).toBe(resolve(firstCustom));
    expect(sessionTempRootForSession(data, 'cold-missing', firstCustom, secondCustom)).toBe(resolve(secondCustom));
    expect(() => sessionTempRootForSession(data, 'bad-pin', 'relative', secondCustom)).toThrow(/Invalid pinned/);
  });

  it('migrates a released default pin after normal close and after idle collection', async () => {
    const data = dataDir();
    const custom = join(dataDir(), 'root-after-release');
    const fallback = resolve(defaultSessionTempCacheRoot());
    const closed = ensureSessionTempDir(data, 'closed-default-pin', fallback);
    await cleanupSessionTempDir(data, 'closed-default-pin', fallback);
    expect(existsSync(closed)).toBe(false);
    expect(sessionTempRootForSession(data, 'closed-default-pin', fallback, custom)).toBe(resolve(custom));

    const idle = ensureSessionTempDir(data, 'idle-default-pin', fallback);
    const old = new Date(Date.now() - 10 * 24 * 60 * 60_000);
    utimesSync(idle, old, old);
    await sweepOrphanSessionTempDirs(data, new Set(['idle-default-pin']), {
      root: fallback, idleMaxDays: 7, liveReferences: async () => new Set<string>(),
    });
    expect(existsSync(idle)).toBe(false);
    expect(sessionTempRootForSession(data, 'idle-default-pin', fallback, custom)).toBe(resolve(custom));
  });

  it('fails closed when a configured root is missing instead of recreating its mountpoint', () => {
    const missing = join(dataDir(), 'unmounted', 'session-tmp');
    writeSessionTempConfig({ sessionTmpRoot: missing });
    const data = dataDir();
    expect(() => ensureSessionTempDir(data, 'blocked')).toThrow(/configured sessionTmpRoot.*writable/);
    expect(existsSync(missing)).toBe(false);
    expect(existsSync(defaultSessionTempCacheRoot())).toBe(false);
  });

  it('fails closed for hand-edited relative or filesystem-root settings', () => {
    const data = dataDir();
    for (const sessionTmpRoot of ['relative/session-tmp', resolve('/')]) {
      writeSessionTempConfig({ sessionTmpRoot });
      expect(() => ensureSessionTempDir(data, 'blocked'), sessionTmpRoot).toThrow(/invalid_sessionTmpRoot|filesystem root/);
      expect(existsSync(defaultSessionTempCacheRoot())).toBe(false);
    }
  });

  it('refuses a hand-edited root inside BOTMUX_HOME', () => {
    const inside = join(homedir(), '.botmux', 'session-tmp');
    writeSessionTempConfig({ sessionTmpRoot: inside });
    expect(() => ensureSessionTempDir(dataDir(), 'blocked')).toThrow(/outside BOTMUX_HOME/);
    expect(existsSync(inside)).toBe(false);
  });

  it('cleans the current and historical default roots after a root switch', async () => {
    const data = dataDir();
    const oldDefault = ensureSessionTempDir(data, 'switched');
    const oldAlias = dirname(dirname(oldDefault));
    roots.push(oldAlias);
    const custom = join(dataDir(), 'new-data-disk');
    mkdirSync(custom, { recursive: true, mode: 0o700 });
    writeSessionTempConfig({ sessionTmpRoot: custom });
    const current = ensureSessionTempDir(data, 'switched');
    roots.push(dirname(dirname(current)));

    await cleanupSessionTempDir(data, 'switched');

    expect(existsSync(oldDefault)).toBe(false);
    expect(existsSync(current)).toBe(false);
  });

  it('separates sibling data directories with the same session id', () => {
    const data = dataDir();
    expect(sessionTempDir(data, 'same')).not.toBe(sessionTempDir(join(dirname(data), 'other-data'), 'same'));
  });

  it('removes only the exact session directory on close', async () => {
    const data = dataDir();
    const one = ensureSessionTempDir(data, 'one');
    const two = ensureSessionTempDir(data, 'two');
    roots.push(dirname(one));
    writeFileSync(join(one, 'artifact'), 'x');
    writeFileSync(join(two, 'artifact'), 'y');

    await cleanupSessionTempDir(data, 'one');
    expect(existsSync(one)).toBe(false);
    expect(readFileSync(join(two, 'artifact'), 'utf8')).toBe('y');
  });

  it('keeps scratch until the worker actually exits', async () => {
    const data = dataDir();
    const path = ensureSessionTempDir(data, 'closing');
    roots.push(dirname(path));
    const worker = Object.assign(new EventEmitter(), {
      exitCode: null,
      signalCode: null,
    }) as ChildProcess;
    const onError = vi.fn();

    cleanupSessionTempDirAfterExit(data, 'closing', worker, onError);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(existsSync(path)).toBe(true);
    worker.emit('exit', 0, null);
    await vi.waitFor(() => expect(existsSync(path)).toBe(false));
    expect(onError).not.toHaveBeenCalled();
  });

  it('rechecks ownership at exit and preserves a resumed generation', async () => {
    const data = dataDir();
    const path = ensureSessionTempDir(data, 'resumed');
    roots.push(dirname(path));
    const worker = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null }) as ChildProcess;
    let ownerIsClosed = true;
    cleanupSessionTempDirAfterExit(data, 'resumed', worker, vi.fn(), () => ownerIsClosed);
    ownerIsClosed = false;
    writeFileSync(join(path, 'new-generation'), 'live');
    worker.emit('exit', 0, null);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(readFileSync(join(path, 'new-generation'), 'utf8')).toBe('live');
  });

  it('detaches the old tree before asynchronous deletion so immediate resume survives', async () => {
    const data = dataDir();
    const path = ensureSessionTempDir(data, 'during-removal');
    roots.push(dirname(path));
    writeFileSync(join(path, 'old'), 'closed');
    const pending = cleanupSessionTempDir(data, 'during-removal');
    expect(existsSync(path)).toBe(false);
    ensureSessionTempDir(data, 'during-removal');
    writeFileSync(join(path, 'new'), 'live');
    await pending;
    expect(readFileSync(join(path, 'new'), 'utf8')).toBe('live');
    expect(existsSync(join(path, 'old'))).toBe(false);
  });

  it('refuses a symlink planted at the session path', () => {
    const data = dataDir();
    const path = ensureSessionTempDir(data, 'linked');
    roots.push(dirname(path));
    rmSync(path, { recursive: true });
    symlinkSync(dataDir(), path);
    expect(() => ensureSessionTempDir(data, 'linked')).toThrow(/not a real directory/);
  });

  it('forwards the scratch variables into persistent-backend panes', () => {
    const path = '/srv/botmux/tmp/sessions/s1';
    const out = buildBotmuxEnvAssignments({ TMPDIR: path, TMP: path, TEMP: path });
    expect(out).toEqual([`TMPDIR=${path}`, `TMP=${path}`, `TEMP=${path}`]);
  });

  it('does not seed a shared tmux server with the session scratch environment', () => {
    const env = { TMPDIR: '/session/scratch', TMP: '/session/scratch', TEMP: '/session/scratch', PATH: '/usr/bin' };
    const client = tmuxEnv(env);
    for (const key of ['TMPDIR', 'TMP', 'TEMP']) expect(client[key]).toBeUndefined();
    expect(client.PATH?.split(':')).toContain('/usr/bin');
    expect(env.TMPDIR).toBe('/session/scratch');
  });
});

describe('scrubSessionTempEnv', () => {
  const KEYS = ['TMPDIR', 'TMP', 'TEMP'] as const;
  const envWith = (path: string): NodeJS.ProcessEnv => ({ TMPDIR: path, TMP: path, TEMP: path, KEEP_ME: 'yes' });

  it('strips the scratch spelled through the current HOME alias and cache root', () => {
    const home = homedir();
    const data = dataDir();
    const scratch = sessionTempDir(data, 'sess-same-home');
    const env = envWith(scratch);
    scrubSessionTempEnv(env);
    for (const key of KEYS) expect(env[key], `${key} should be stripped`).toBeUndefined();
    expect(env.KEEP_ME).toBe('yes');

    const cacheSpelling = join(home, '.cache', 'botmux', 'session-tmp', 'ab', 'cd');
    const cacheEnv = envWith(cacheSpelling);
    scrubSessionTempEnv(cacheEnv);
    for (const key of KEYS) expect(cacheEnv[key], `${key} cache spelling should be stripped`).toBeUndefined();
  });

  // Regression: a supported per-bot `env.HOME` override
  // (core/per-bot-env.ts locks HOME as "may override, never unset") makes the
  // nested `botmux plugin ...` process run with a HOME different from the one
  // the worker used to mint the session scratch. The scrubber must recognise the
  // path from its deterministic layout instead of recomputing roots from its
  // own HOME.
  it('strips a scratch minted under a different HOME (per-bot HOME override)', () => {
    const workerHome = dataDir();
    vi.stubEnv('HOME', workerHome);
    const workerData = dataDir();
    const scratchFromWorker = sessionTempDir(workerData, 'sess-home-override');
    if (process.getuid) expect(scratchFromWorker).toMatch(new RegExp(`^/tmp/bm${process.getuid()}/[0-9a-f]{8}/[0-9a-f]{8}/[0-9a-f]{16}$`));

    const overrideHome = dataDir();
    vi.stubEnv('HOME', overrideHome);
    const env = envWith(scratchFromWorker);
    scrubSessionTempEnv(env);
    for (const key of KEYS) {
      expect(env[key], `${key} must be stripped despite the HOME mismatch`).toBeUndefined();
    }
    expect(env.KEEP_ME).toBe('yes');

    const profile8 = createHash('sha256').update(resolve(workerData)).digest('hex').slice(0, 8);
    const key16 = createHash('sha256').update('sess-home-override').digest('hex').slice(0, 16);
    const cacheUnderWorker = join(workerHome, '.cache', 'botmux', 'session-tmp', profile8, key16);
    const cacheEnv = envWith(cacheUnderWorker);
    scrubSessionTempEnv(cacheEnv);
    for (const key of KEYS) {
      expect(cacheEnv[key], `${key} worker-cache spelling must be stripped under the override HOME`).toBeUndefined();
    }
  });

  it('keeps operator TMPDIR values that are not botmux session paths', () => {
    // Build the dynamic operator root under the platform-neutral system temp
    // parent. On POSIX use /tmp literally: when this suite runs inside a
    // botmux review session, os.tmpdir() is the session's own /tmp/bm<uid>
    // alias and a fixture nested there would itself match the session layout.
    const neutralTempParent = process.platform === 'win32' ? tmpdir() : '/tmp';
    const operatorRoot = mkdtempSync(join(neutralTempParent, 'scrub-operator-'));
    roots.push(operatorRoot);
    const operatorPaths = [
      join(operatorRoot, 'operator-tmp'),
      join(operatorRoot, 'home', 'tmp', 'mine'),
      '/var/tmp/operator',
      '/tmp/ordinary-tmp',
    ];
    for (const path of operatorPaths) {
      const env = envWith(path);
      scrubSessionTempEnv(env);
      for (const key of KEYS) expect(env[key], `${key}=${path} must be preserved`).toBe(path);
      expect(env.KEEP_ME).toBe('yes');
    }
  });

  it.skipIf(process.platform === 'win32')('leaves POSIX backslash filenames and hardcoded hub lookalikes untouched', () => {
    // On POSIX backslash is a legal filename character, not a separator: these
    // strings must not be recognised as the session-tmp layout.
    const backslashPaths = [
      '/srv/operator\\.cache\\botmux\\session-tmp\\custom',
      '/tmp/bm0/00112233\\aabbccdd\\0011223344556677',
    ];
    for (const path of backslashPaths) {
      const env = { TMPDIR: path, TMP: path, TEMP: path };
      scrubSessionTempEnv(env);
      for (const key of KEYS) expect(env[key], `backslash path ${path} must be preserved`).toBe(path);
    }
    const lookalike = '/tmp/bm0/not-hex/zz/qq';
    const env = { TMPDIR: lookalike };
    scrubSessionTempEnv(env);
    expect(env.TMPDIR).toBe(lookalike);
  });

  it('leaves blank and whitespace-only values untouched', () => {
    const env: NodeJS.ProcessEnv = { TMPDIR: '/tmp/x', TMP: '   ', TEMP: '' };
    scrubSessionTempEnv(env);
    expect(env.TMPDIR).toBe('/tmp/x');
    expect(env.TMP).toBe('   ');
    expect(env.TEMP).toBe('');
  });

  it.skipIf(process.platform === 'win32')('strips cache descendants even when a nested segment is named session-tmp', () => {
    // R4 review 6141033366: checking only the LAST `session-tmp` segment let a
    // same-named descendant shadow the real `.cache/botmux/session-tmp` root.
    const workerHome = '/tmp/plugin-worker-home-wdfYCC';
    const nestedPaths = [
      `${workerHome}/.cache/botmux/session-tmp/2696fe33/9711a620ec764b1a/session-tmp/nested`,
      `${workerHome}/.cache/botmux/session-tmp/2696fe33/9711a620ec764b1a/ordinary/session-tmp/nested`,
      `${workerHome}/.cache/botmux/session-tmp/2696fe33/9711a620ec764b1a/session-tmp`,
      // Legacy layout whose session segment is literally "session-tmp".
      `${workerHome}/.cache/botmux/session-tmp/2696fe3344556677/session-tmp`,
      // Ordinary descendant under the root still strips.
      `${workerHome}/.cache/botmux/session-tmp/2696fe33/9711a620ec764b1a/whatever`,
    ];
    for (const path of nestedPaths) {
      const env = { TMPDIR: path, TMP: path, TEMP: path };
      scrubSessionTempEnv(env);
      for (const key of KEYS) expect(env[key], `nested cache path ${path} must be stripped`).toBeUndefined();
    }
    // A bare `session-tmp` segment without the `.cache/botmux` prefix is not a
    // botmux cache root and must be preserved.
    const ordinaryNested = '/srv/ordinary/session-tmp/nested';
    const kept = { TMPDIR: ordinaryNested };
    scrubSessionTempEnv(kept);
    expect(kept.TMPDIR).toBe(ordinaryNested);
  });

  it.skipIf(!process.getuid)('validates hub hex segments against the current uid', () => {
    const hub = `/tmp/bm${process.getuid!()}`;
    const malformed = `${hub}/not-hex/zz/qq`;
    const malformedEnv = { TMPDIR: malformed };
    scrubSessionTempEnv(malformedEnv);
    expect(malformedEnv.TMPDIR).toBe(malformed);

    const wellFormed = `${hub}/00112233/aabbccdd/0011223344556677`;
    const wellFormedEnv = { TMPDIR: wellFormed };
    scrubSessionTempEnv(wellFormedEnv);
    expect(wellFormedEnv.TMPDIR).toBeUndefined();
  });

  it.skipIf(!process.getuid)('resolves relative values against the supplied child cwd', () => {
    const suffix = `bm${process.getuid!()}/d8576815/ada5f69d/abe633f3a47a2758`;
    // A manifest pairing cwd=/tmp with this relative value resolves to the real
    // session scratch in the child; the scrub must use that cwd base.
    const poisoned = { TMPDIR: suffix, TMP: suffix, TEMP: suffix };
    scrubSessionTempEnv(poisoned, '/tmp');
    for (const key of KEYS) expect(poisoned[key], 'relative session spelling under child cwd must be stripped').toBeUndefined();

    // A relative value resolving to an ordinary directory is kept.
    const ordinary = { TMPDIR: './operator-tmp' };
    scrubSessionTempEnv(ordinary, '/tmp');
    expect(ordinary.TMPDIR).toBe('./operator-tmp');

    // Absolute values are recognised structurally regardless of the cwd base.
    const absolute = { TMPDIR: `/tmp/${suffix}` };
    scrubSessionTempEnv(absolute, '/nonexistent-scrub-cwd');
    expect(absolute.TMPDIR).toBeUndefined();
  });

  // R5 review 6142159327: the `cwd = process.cwd()` default parameter was
  // evaluated eagerly on every call, so a process whose cwd had been deleted
  // threw uv_cwd even for absolute TMPDIR or an empty env (a fleet supervisor
  // started from a since-removed checkout hits this on the next env scrub).
  // Run the probe in an independent child that deletes its OWN cwd; the test
  // runner's cwd is never removed.
  it.skipIf(process.platform === 'win32')('does not read process.cwd() eagerly when the cwd was deleted', () => {
    const modulePath = fileURLToPath(new URL('../src/core/session-temp.js', import.meta.url));
    const probeSource = `
      import { mkdtempSync, rmSync } from 'node:fs';
      import { tmpdir } from 'node:os';
      import { join } from 'node:path';
      import { scrubSessionTempEnv } from ${JSON.stringify(modulePath)};
      const dir = mkdtempSync(join(tmpdir(), 'uv-cwd-probe-'));
      process.chdir(dir);
      rmSync(dir, { recursive: true, force: true });
      const out = { phases: {} };
      try {
        scrubSessionTempEnv({ TMPDIR: '/tmp/absolute-operator-tmp', TMP: '/tmp/absolute-operator-tmp', TEMP: '/tmp/absolute-operator-tmp' });
        out.phases.absolute = 'ok';
      } catch (e) { out.phases.absolute = String((e && e.code) || e); }
      try {
        scrubSessionTempEnv({});
        out.phases.empty = 'ok';
      } catch (e) { out.phases.empty = String((e && e.code) || e); }
      try {
        const env = { TMPDIR: '/tmp/absolute-operator-tmp' };
        scrubSessionTempEnv(env);
        out.phases.absoluteKept = env.TMPDIR;
      } catch (e) { out.phases.absoluteKept = 'THREW:' + String((e && e.code) || e); }
      console.log('PROBE_RESULT ' + JSON.stringify(out));
    `;
    const probe = spawnSyncTsEvalWithRepoImports(probeSource, { encoding: 'utf8', timeout: 60_000 });
    expect(probe.status, `probe failed: ${probe.stderr}`).toBe(0);
    const line = (probe.stdout ?? '').split('\n').map((l) => l.trim()).find((l) => l.startsWith('PROBE_RESULT '));
    expect(line, `no probe result; stdout=${probe.stdout} stderr=${probe.stderr}`).toBeTruthy();
    const result = JSON.parse(line!.slice('PROBE_RESULT '.length)) as {
      phases: Record<string, string>;
    };
    expect(result.phases.absolute, `absolute TMPDIR scrub must not touch cwd: ${JSON.stringify(result)}`).toBe('ok');
    expect(result.phases.empty, `empty env must not touch cwd: ${JSON.stringify(result)}`).toBe('ok');
    expect(result.phases.absoluteKept).toBe('/tmp/absolute-operator-tmp');
  });
});

describe('orphan scratch sweep (#1748)', () => {
  const later = () => Date.now() + 10 * 60_000;
  const noLive = async () => new Set<string>();

  function sweepRoot(): string {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-scratch-sweep-')));
    roots.push(root);
    return root;
  }

  function legacyDir(root: string, data: string, sessionId: string): string {
    const profile = createHash('sha256').update(resolve(data)).digest('hex').slice(0, 16);
    const path = join(root, profile, sessionId);
    mkdirSync(path, { recursive: true });
    return path;
  }

  function ageTree(path: string, at: Date): void {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      if (entry.isDirectory() && !entry.isSymbolicLink()) ageTree(child, at);
      else if (!entry.isSymbolicLink()) utimesSync(child, at, at);
    }
    utimesSync(path, at, at);
  }

  function oldTree(path: string): void {
    ageTree(path, new Date(Date.now() - 10 * 24 * 60 * 60_000));
  }

  it('removes scratch of sessions that are not active and keeps every active one', async () => {
    const root = sweepRoot();
    const data = dataDir();
    const active = ensureSessionTempDir(data, 'suspended-active', root);
    const closed = ensureSessionTempDir(data, 'closed', root);
    const unknown = ensureSessionTempDir(data, 'no-row-anywhere', root);
    writeFileSync(join(active, 'clone'), 'keep');

    const removed = await sweepOrphanSessionTempDirs(data, new Set(['suspended-active']), {
      root, now: later(), liveReferences: noLive,
    });

    expect(removed.sort()).toEqual([closed, unknown].sort());
    expect(readFileSync(join(active, 'clone'), 'utf8')).toBe('keep');
    expect(existsSync(closed)).toBe(false);
    expect(existsSync(unknown)).toBe(false);
  });

  it('keeps every active tree by default even when idleMaxDays is explicitly zero', async () => {
    const root = sweepRoot();
    const data = dataDir();
    const active = ensureSessionTempDir(data, 'active-default-off', root);
    writeFileSync(join(active, 'artifact'), 'keep');
    oldTree(active);
    const probe = vi.fn(noLive);

    const removed = await sweepOrphanSessionTempDirs(data, new Set(['active-default-off']), {
      root, idleMaxDays: 0, liveReferences: probe,
    });

    expect(removed).toEqual([]);
    expect(probe).not.toHaveBeenCalled();
    expect(readFileSync(join(active, 'artifact'), 'utf8')).toBe('keep');
  });

  it('reclaims an active tree only after the opted-in whole-tree idle threshold', async () => {
    const root = sweepRoot();
    const data = dataDir();
    const active = ensureSessionTempDir(data, 'active-idle-expired', root);
    mkdirSync(join(active, 'nested'));
    writeFileSync(join(active, 'nested', 'artifact'), 'old');
    oldTree(active);

    const removed = await sweepOrphanSessionTempDirs(data, new Set(['active-idle-expired']), {
      root, idleMaxDays: 7, liveReferences: noLive,
    });

    expect(removed).toEqual([active]);
    expect(existsSync(active)).toBe(false);
  });

  it('keeps an active tree with an old root but a recently modified nested file', async () => {
    const root = sweepRoot();
    const data = dataDir();
    const active = ensureSessionTempDir(data, 'active-nested-write', root);
    mkdirSync(join(active, 'nested'));
    const artifact = join(active, 'nested', 'artifact');
    writeFileSync(artifact, 'old');
    oldTree(active);
    const now = new Date();
    utimesSync(artifact, now, now);
    const probe = vi.fn(noLive);

    const removed = await sweepOrphanSessionTempDirs(data, new Set(['active-nested-write']), {
      root, idleMaxDays: 7, liveReferences: probe,
    });

    expect(removed).toEqual([]);
    expect(probe).not.toHaveBeenCalled();
    expect(readFileSync(artifact, 'utf8')).toBe('old');
  });

  it('keeps an idle-active tree referenced by a live process or when probing is unknown', async () => {
    const root = sweepRoot();
    const unknownRoot = sweepRoot();
    const data = dataDir();
    const referenced = ensureSessionTempDir(data, 'active-referenced', root);
    const unknown = ensureSessionTempDir(data, 'active-unknown', unknownRoot);
    oldTree(referenced);
    oldTree(unknown);

    const kept = await sweepOrphanSessionTempDirs(data, new Set(['active-referenced']), {
      root, idleMaxDays: 7, liveReferences: async () => new Set([referenced]),
    });
    const skipped = await sweepOrphanSessionTempDirs(data, new Set(['active-unknown']), {
      root: unknownRoot, idleMaxDays: 7, liveReferences: async () => null,
    });

    expect(kept).toEqual([]);
    expect(skipped).toEqual([]);
    expect(existsSync(referenced)).toBe(true);
    expect(existsSync(unknown)).toBe(true);
  });

  it('keeps an idle-active tree claimed by a resume after the process probe', async () => {
    const root = sweepRoot();
    const data = dataDir();
    const active = ensureSessionTempDir(data, 'active-resume-race', root);
    oldTree(active);

    const removed = await sweepOrphanSessionTempDirs(data, new Set(['active-resume-race']), {
      root,
      idleMaxDays: 7,
      liveReferences: async () => {
        ensureSessionTempDir(data, 'active-resume-race', root);
        return new Set<string>();
      },
    });

    expect(removed).toEqual([]);
    expect(existsSync(active)).toBe(true);
  });

  it('continues old-default cleanup when the current custom disk is unavailable', async () => {
    const data = dataDir();
    const old = ensureSessionTempDir(data, 'old-default-survives-mount-loss');
    roots.push(dirname(dirname(old)));
    const physical = realpathSync(old);
    oldTree(old);
    const missing = join(dataDir(), 'unmounted-current');
    writeSessionTempConfig({ sessionTmpRoot: missing });

    const removed = await sweepOrphanSessionTempDirs(data, new Set(), { liveReferences: noLive });

    expect(removed).toEqual([physical]);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(missing)).toBe(false);
  });

  it('sweeps a configured root and the old default with each root’s own live spellings', async () => {
    const data = dataDir();
    const oldDefault = ensureSessionTempDir(data, 'old-default-orphan');
    const oldAlias = dirname(dirname(oldDefault));
    roots.push(oldAlias);
    const oldPhysical = realpathSync(oldDefault);
    const custom = join(dataDir(), 'new-root');
    mkdirSync(custom, { recursive: true, mode: 0o700 });
    writeSessionTempConfig({ sessionTmpRoot: custom });
    const current = ensureSessionTempDir(data, 'new-root-orphan');
    roots.push(dirname(dirname(current)));
    const currentPhysical = realpathSync(current);
    oldTree(oldDefault);
    oldTree(current);
    const probed: string[] = [];

    const removed = await sweepOrphanSessionTempDirs(data, new Set(), {
      liveReferences: async paths => { probed.push(...paths); return new Set<string>(); },
    });

    expect(removed.sort()).toEqual([oldPhysical, currentPhysical].sort());
    expect(probed).toContain(oldDefault);
    expect(probed).toContain(current);
    expect(existsSync(oldDefault)).toBe(false);
    expect(existsSync(current)).toBe(false);
  });

  it('retains and sweeps every historical custom root across A → B → C switches', async () => {
    const data = dataDir();
    const paths: string[] = [];
    const physical: string[] = [];
    for (const [id, name] of [['old-a', 'root-a'], ['old-b', 'root-b'], ['old-c', 'root-c']] as const) {
      const custom = join(dataDir(), name);
      mkdirSync(custom, { recursive: true, mode: 0o700 });
      mergeGlobalConfig({ sessionTmpRoot: custom });
      const path = ensureSessionTempDir(data, id);
      paths.push(path);
      roots.push(dirname(dirname(path)));
      physical.push(realpathSync(path));
      oldTree(path);
    }

    const removed = await sweepOrphanSessionTempDirs(data, new Set(), { liveReferences: noLive });

    expect(removed.sort()).toEqual(physical.sort());
    for (const path of paths) expect(existsSync(path)).toBe(false);
    expect(readGlobalConfig().sessionTmpRootHistory).toHaveLength(3);
  });

  it('close cleanup accepts the session’s pinned root even after later switches', async () => {
    const data = dataDir();
    const rootA = join(dataDir(), 'root-a');
    const rootB = join(dataDir(), 'root-b');
    mkdirSync(rootA, { recursive: true, mode: 0o700 });
    mergeGlobalConfig({ sessionTmpRoot: rootA });
    const pinned = ensureSessionTempDir(data, 'pinned-a');
    roots.push(dirname(dirname(pinned)));
    mergeGlobalConfig({ sessionTmpRoot: rootB });
    mkdirSync(rootB, { recursive: true, mode: 0o700 });

    await cleanupSessionTempDir(data, 'pinned-a', rootA);

    expect(existsSync(pinned)).toBe(false);
  });

  it('re-checks ownership per root so a cross-root resume is not deleted by the fan-out', async () => {
    // P1 overlap: the close cleanup fans out [pinned A, current B, ...] and
    // awaits each root's whole removal. A resume after A is claimed rotates the
    // pin to B and owns a fresh B tree by the time the fan-out reaches B. The
    // ownership predicate must be re-evaluated inside every path's claim lock.
    const data = dataDir();
    const rootA = join(dataDir(), 'root-a');
    const rootB = join(dataDir(), 'root-b');
    mkdirSync(rootA, { recursive: true, mode: 0o700 });
    mkdirSync(rootB, { recursive: true, mode: 0o700 });

    mergeGlobalConfig({ sessionTmpRoot: rootA });
    const pinnedAAlias = ensureSessionTempDir(data, 'cross-root-resume');
    roots.push(dirname(dirname(pinnedAAlias)));
    const aPhys = sessionTempDir(data, 'cross-root-resume', rootA);

    mergeGlobalConfig({ sessionTmpRoot: rootB });
    const bAlias = ensureSessionTempDir(data, 'cross-root-resume');
    roots.push(dirname(dirname(bAlias)));
    const bPhys = sessionTempDir(data, 'cross-root-resume', rootB);
    writeFileSync(join(bPhys, 'LIVE'), 'resumed generation');

    // Mirror worker-pool's mayCleanup: closed at the gate, then the generation
    // flips to active once A's current-layout leaf has been claimed/renamed.
    let resumed = false;
    const mayCleanup = (): boolean => {
      if (!resumed && !existsSync(aPhys)) resumed = true;
      return !resumed;
    };

    const worker = Object.assign(new EventEmitter(), { exitCode: 0, signalCode: null }) as ChildProcess;
    cleanupSessionTempDirAfterExit(data, 'cross-root-resume', worker, vi.fn(), mayCleanup, undefined, rootA);

    await vi.waitFor(() => expect(existsSync(join(bPhys, 'LIVE'))).toBe(true));
    // Let the multi-root fan-out reach and attempt B.
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(existsSync(join(bPhys, 'LIVE'))).toBe(true);
    expect(existsSync(bPhys)).toBe(true);
    expect(existsSync(aPhys)).toBe(false);
  });

  it('does not heartbeat or release a claim lock a stale takeover replaced', () => {
    // P2-2: without an owner token a stalled holder's unconditional finally
    // deletes the successor's fresh lock, letting a third claimant through.
    const dir = dataDir();
    const target = join(dir, 'leaf');
    mkdirSync(target, { recursive: true });
    const lock = `${target}.claim-lock`;
    const successorToken = 'successor-owner-token';

    const result = withSessionTempClaimLock(target, heartbeat => {
      // A successor reclaimed the stale lock while this holder was stalled.
      rmSync(lock, { recursive: true, force: true });
      mkdirSync(lock, { mode: 0o700 });
      writeFileSync(join(lock, 'owner'), successorToken, { mode: 0o600 });
      expect(() => heartbeat()).toThrow(/ownership lost/);
      return 'held';
    });

    expect(result).toBe('held');
    // The displaced holder must not remove the successor's lock.
    expect(existsSync(lock)).toBe(true);
    expect(readFileSync(join(lock, 'owner'), 'utf8')).toBe(successorToken);
    rmSync(lock, { recursive: true, force: true });
  });

  it('keeps the event loop responsive while waiting on async claim-lock contention and respects stolen ownership', async () => {
    const dir = dataDir();
    const target = join(dir, 'async-leaf');
    mkdirSync(target, { recursive: true });
    const lock = `${target}.claim-lock`;
    mkdirSync(lock, { mode: 0o700 });
    writeFileSync(join(lock, 'owner'), 'holder-1', { mode: 0o600 });

    let timerTicks = 0;
    const releaser = setTimeout(() => {
      timerTicks++;
      rmSync(lock, { recursive: true, force: true });
    }, 30);

    const successorToken = 'async-successor-owner';
    try {
      const value = await withSessionTempClaimLockAsync(target, async heartbeat => {
        // Confirm the event loop ran while we were contending on the lock.
        expect(timerTicks).toBeGreaterThan(0);
        // Simulate a stale takeover replacing our lock while body is awaiting.
        rmSync(lock, { recursive: true, force: true });
        mkdirSync(lock, { mode: 0o700 });
        writeFileSync(join(lock, 'owner'), successorToken, { mode: 0o600 });
        expect(() => heartbeat()).toThrow(/ownership lost/);
        return 'async-held';
      });
      expect(value).toBe('async-held');
      expect(existsSync(lock)).toBe(true);
      expect(readFileSync(join(lock, 'owner'), 'utf8')).toBe(successorToken);
    } finally {
      clearTimeout(releaser);
      rmSync(lock, { recursive: true, force: true });
    }
  });

  it('yields to the event loop while sweeping a multi-hundred-file dormant active tree', async () => {
    const root = sweepRoot();
    const data = dataDir();
    const active = ensureSessionTempDir(data, 'active-large-yield', root);
    for (let i = 0; i < 160; i++) {
      writeFileSync(join(active, `f-${i}`), 'old');
    }
    oldTree(active);

    let timerFiredDuringSweep = false;
    let sweepSettled = false;
    const sweepPromise = sweepOrphanSessionTempDirs(data, new Set(['active-large-yield']), {
      root,
      idleMaxDays: 7,
      liveReferences: noLive,
    }).finally(() => { sweepSettled = true; });
    const timer = setTimeout(() => {
      if (!sweepSettled) timerFiredDuringSweep = true;
    }, 0);
    const removed = await sweepPromise;
    clearTimeout(timer);

    expect(removed).toEqual([active]);
    expect(existsSync(active)).toBe(false);
    expect(timerFiredDuringSweep).toBe(true);
  });

  it('reclaims a dead-PID claim lock even when its mtime is in the future after clock rollback', async () => {
    const root = sweepRoot();
    const mine = dataDir();
    const leaf = ensureSessionTempDir(mine, 'dead-pid-future-lock', root);
    const lock = `${leaf}.claim-lock`;
    mkdirSync(lock, { mode: 0o700 });
    // PID 999999999 is well above Linux/macOS PID_MAX (guaranteed ESRCH).
    writeFileSync(join(lock, 'owner'), '999999999-0123456789abcdef01234567', { mode: 0o600 });
    const future = new Date(Date.now() + 60 * 60_000);
    utimesSync(lock, future, future);

    const entered = await withSessionTempClaimLockAsync(leaf, async () => 'reclaimed');
    expect(entered).toBe('reclaimed');
    expect(existsSync(lock)).toBe(false);

    // Same dead-PID future-mtime lock is also cleaned by sweepOrphanSessionTempDirs.
    mkdirSync(lock, { mode: 0o700 });
    writeFileSync(join(lock, 'owner'), '999999999-0123456789abcdef01234567', { mode: 0o600 });
    utimesSync(lock, future, future);
    await sweepOrphanSessionTempDirs(mine, new Set(['dead-pid-future-lock']), { root, liveReferences: noLive });
    expect(existsSync(lock)).toBe(false);
  });

  it('reclaims a stale real lease lock and removes lease and reaping files', () => {
    const dir = dataDir();
    mkdirSync(dir, { recursive: true });
    const lock = join(dir, 'real-lease.claim-lock');
    const owner = '999999999-0123456789abcdef01234567';
    const lease = tryAcquireDirLeaseLockOnce(lock, owner);
    expect(lease).toBeDefined();
    expect(readdirSync(lock).some(name => name.startsWith('lease-'))).toBe(true);

    const stale = new Date(Date.now() - 10 * 60_000);
    utimesSync(lock, stale, stale);

    const reclaimed = tryReclaimStaleDirLeaseLock(lock, {
      nowMs: Date.now(),
      staleMs: 5 * 60_000,
      parsePid: raw => {
        const match = /^(\d+)-[0-9a-f]{24}$/.exec(raw);
        return match ? Number.parseInt(match[1]!, 10) : undefined;
      },
      isPidAlive: () => false,
    });

    expect(reclaimed).toBe(true);
    expect(existsSync(lock)).toBe(false);
  });

  it('serializes concurrent stale claim-lock reclaimers without overlapping critical sections', async () => {
    const dir = dataDir();
    const target = join(dir, 'contended-stale-leaf');
    mkdirSync(target, { recursive: true });
    const lock = `${target}.claim-lock`;
    mkdirSync(lock, { mode: 0o700 });
    writeFileSync(join(lock, 'owner'), '999999999-0123456789abcdef01234567', { mode: 0o600 });
    const aged = new Date(Date.now() - 10 * 60_000);
    utimesSync(lock, aged, aged);

    let inCritical = 0;
    let maxConcurrent = 0;
    await Promise.all(Array.from({ length: 6 }, () => withSessionTempClaimLockAsync(target, async () => {
      inCritical++;
      maxConcurrent = Math.max(maxConcurrent, inCritical);
      await new Promise(resolve => setTimeout(resolve, 25));
      inCritical--;
    })));

    expect(maxConcurrent).toBe(1);
    expect(existsSync(lock)).toBe(false);
  });

  it('does not delete a normal successor claim-lock acquired between stale recheck and teardown', async () => {
    const dir = dataDir();
    const target = join(dir, 'recheck-teardown-race');
    mkdirSync(target, { recursive: true });
    const lock = `${target}.claim-lock`;

    // Old holder H acquires the lock, then its lock mtime ages past the stale window.
    let active = 0;
    let maxActive = 0;
    let releaseOldHolder!: () => void;
    let oldHolderInBody!: () => void;
    const oldHolderEntered = new Promise<void>(resolve => { oldHolderInBody = resolve; });
    const oldHolderDone = withSessionTempClaimLockAsync(target, async () => {
      oldHolderInBody();
      await new Promise<void>(resolve => { releaseOldHolder = resolve; });
    });
    await oldHolderEntered;

    // Backdate H's lock so reclaimer R's stale recheck returns true.
    const aged = new Date(Date.now() - 10 * 60_000);
    utimesSync(lock, aged, aged);

    let releaseSuccessor!: () => void;
    let successorPromise: Promise<void> | undefined;
    let thirdPartyPromise: Promise<void> | undefined;
    let hookRan = false;

    // Reclaimer R starts; right AFTER its stale recheck passes and BEFORE
    // teardown syscalls execute, old holder H exits/releases its lock and normal
    // successor S acquires the lock synchronously on the uncontended fast path.
    const reclaimerDone = withSessionTempClaimLockAsync(target, async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise(resolve => setTimeout(resolve, 15));
      active--;
    }, {
      onBeforeStaleTeardown: () => {
        if (hookRan) return;
        hookRan = true;
        const entries = readdirSync(lock);
        for (const name of entries) unlinkSync(join(lock, name));
        rmSync(lock, { recursive: true, force: true });
        // Normal successor S acquires synchronously before returning its Promise.
        successorPromise = withSessionTempClaimLockAsync(target, async () => {
          active++;
          maxActive = Math.max(maxActive, active);
          await new Promise<void>(resolve => { releaseSuccessor = resolve; });
          active--;
        });
      },
    });

    await vi.waitFor(() => expect(hookRan).toBe(true));
    expect(successorPromise).toBeDefined();
    // Third claimant T arrives while S still holds the critical section.
    thirdPartyPromise = withSessionTempClaimLockAsync(target, async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise(resolve => setTimeout(resolve, 10));
      active--;
    });
    // Give R and T several retry ticks while S is still inside critical section.
    await new Promise(resolve => setTimeout(resolve, 45));
    expect(active).toBe(1);
    expect(maxActive).toBe(1);
    expect(existsSync(lock)).toBe(true);

    releaseSuccessor();
    releaseOldHolder();
    await Promise.all([oldHolderDone, successorPromise, reclaimerDone, thirdPartyPromise]);

    expect(maxActive).toBe(1);
    expect(existsSync(lock)).toBe(false);
  });

  it('lets a resumed session recreate the scratch the sweep removed', async () => {
    const root = sweepRoot();
    const data = dataDir();
    const path = ensureSessionTempDir(data, 'closed-then-resumed', root);
    await sweepOrphanSessionTempDirs(data, new Set(), { root, now: later(), liveReferences: noLive });
    expect(existsSync(path)).toBe(false);

    expect(ensureSessionTempDir(data, 'closed-then-resumed', root)).toBe(path);
    expect(existsSync(path)).toBe(true);
  });

  it('keeps directories inside the grace window and ones a live process uses', async () => {
    const root = sweepRoot();
    const data = dataDir();
    const fresh = ensureSessionTempDir(data, 'just-spawned', root);
    const used = ensureSessionTempDir(data, 'row-lost-but-running', root);
    utimesSync(used, new Date(Date.now() - 10 * 60_000), new Date(Date.now() - 10 * 60_000));
    const probe = vi.fn(async (paths: readonly string[]) => new Set(paths.filter(p => p === used)));

    const removed = await sweepOrphanSessionTempDirs(data, new Set(), { root, liveReferences: probe });

    expect(removed).toEqual([]);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(used)).toBe(true);
    expect(probe).toHaveBeenCalledWith([used]);
  });

  it('keeps a directory a resume claimed after the liveness probe ran', async () => {
    const root = sweepRoot();
    const data = dataDir();
    const path = ensureSessionTempDir(data, 'resumed-mid-sweep', root);
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(path, old, old);
    // The resumed worker claims its scratch after the probe saw no process.
    const probe = async () => { ensureSessionTempDir(data, 'resumed-mid-sweep', root); return new Set<string>(); };

    const removed = await sweepOrphanSessionTempDirs(data, new Set(), { root, liveReferences: probe });

    expect(removed).toEqual([]);
    expect(existsSync(path)).toBe(true);
  });

  it('removes nothing while no process can be seen (a v3 attempt has no store row)', async () => {
    const root = sweepRoot();
    const data = dataDir();
    const rowless = ensureSessionTempDir(data, 'v3-attempt-without-row', root);
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(rowless, old, old);

    const removed = await sweepOrphanSessionTempDirs(data, new Set(), { root, liveReferences: async () => null });

    expect(removed).toEqual([]);
    expect(existsSync(rowless)).toBe(true);
  });

  it('refreshes the mtime of an existing directory when a session claims it again', () => {
    const root = sweepRoot();
    const data = dataDir();
    const path = ensureSessionTempDir(data, 'resumed', root);
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(path, old, old);
    ensureSessionTempDir(data, 'resumed', root);
    expect(Date.now() - statSync(path).mtimeMs).toBeLessThan(60_000);
  });

  it('reconciles the pre-shortening layout of the same data dir too', async () => {
    const root = sweepRoot();
    const data = dataDir();
    const keep = legacyDir(root, data, 'legacy-active');
    const drop = legacyDir(root, data, 'legacy-closed');

    await sweepOrphanSessionTempDirs(data, new Set(['legacy-active']), { root, now: later(), liveReferences: noLive });

    expect(existsSync(keep)).toBe(true);
    expect(existsSync(drop)).toBe(false);
  });

  it('leaves another data dir’s sessions alone while that data dir exists', async () => {
    const root = sweepRoot();
    const mine = dataDir();
    const other = dataDir();
    mkdirSync(other, { recursive: true });
    const foreign = ensureSessionTempDir(other, 'their-session', root);

    await sweepOrphanSessionTempDirs(mine, new Set(), { root, now: later(), liveReferences: noLive });

    expect(existsSync(foreign)).toBe(true);
  });

  it('removes the profile of a data dir that no longer exists', async () => {
    const root = sweepRoot();
    const mine = dataDir();
    const gone = dataDir();
    const orphan = ensureSessionTempDir(gone, 'never-resumable', root);

    await sweepOrphanSessionTempDirs(mine, new Set(), { root, now: later(), liveReferences: noLive });
    expect(existsSync(orphan)).toBe(false);
    await sweepOrphanSessionTempDirs(mine, new Set(), { root, now: later(), liveReferences: noLive });
    expect(existsSync(dirname(orphan))).toBe(false);
  });

  it('keeps a non-empty profile that recorded no data dir, removes empty ones', async () => {
    const root = sweepRoot();
    const mine = dataDir();
    const unmarked = join(root, 'deadbeef', '0123456789abcdef');
    mkdirSync(unmarked, { recursive: true });
    const empty = join(root, 'cafebabe');
    mkdirSync(empty);

    await sweepOrphanSessionTempDirs(mine, new Set(), { root, now: later(), liveReferences: noLive });

    expect(existsSync(unmarked)).toBe(true);
    expect(existsSync(empty)).toBe(false);
  });

  it('finishes trees a crashed remover had already detached, in any profile', async () => {
    const root = sweepRoot();
    const mine = dataDir();
    const leftover = join(root, 'deadbeef', '0123456789abcdef.retired-4242-0011223344556677');
    mkdirSync(join(leftover, 'node_modules'), { recursive: true });

    await sweepOrphanSessionTempDirs(mine, new Set(), { root, now: later(), liveReferences: noLive });

    expect(existsSync(leftover)).toBe(false);
  });

  it('collects stale lock-only and detached-plus-lock crash residue without touching fresh locks', async () => {
    const root = sweepRoot();
    const mine = dataDir();
    const lockOnly = ensureSessionTempDir(mine, 'lock-only', root);
    rmSync(lockOnly, { recursive: true });
    const staleLock = `${lockOnly}.claim-lock`;
    mkdirSync(staleLock);
    oldTree(dirname(lockOnly));

    await sweepOrphanSessionTempDirs(mine, new Set(), { root, now: later(), liveReferences: noLive });
    await sweepOrphanSessionTempDirs(mine, new Set(), { root, now: later() + 60_000, liveReferences: noLive });
    expect(existsSync(staleLock)).toBe(false);
    expect(existsSync(dirname(lockOnly))).toBe(false);

    const detachedSource = ensureSessionTempDir(mine, 'detached-lock', root);
    const detached = `${detachedSource}.retired-4242-0011223344556677`;
    renameSync(detachedSource, detached);
    const detachedLock = `${detachedSource}.claim-lock`;
    mkdirSync(detachedLock);
    oldTree(dirname(detachedSource));
    await sweepOrphanSessionTempDirs(mine, new Set(), { root, now: later(), liveReferences: noLive });
    expect(existsSync(detached)).toBe(false);
    expect(existsSync(detachedLock)).toBe(false);

    const fresh = ensureSessionTempDir(mine, 'fresh-lock', root);
    const freshLock = `${fresh}.claim-lock`;
    mkdirSync(freshLock);
    await sweepOrphanSessionTempDirs(mine, new Set(), { root, liveReferences: noLive });
    expect(existsSync(freshLock)).toBe(true);
  });

  it('runs extra same-lifetime cleanup behind the ownership check', async () => {
    const data = dataDir();
    const path = ensureSessionTempDir(data, 'with-gateway');
    roots.push(dirname(path));
    const worker = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null }) as ChildProcess;
    const alsoRemove = vi.fn();
    let owned = false;
    cleanupSessionTempDirAfterExit(data, 'with-gateway', worker, vi.fn(), () => owned, alsoRemove);
    worker.emit('exit', 0, null);
    expect(alsoRemove).not.toHaveBeenCalled();

    const second = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null }) as ChildProcess;
    owned = true;
    cleanupSessionTempDirAfterExit(data, 'with-gateway', second, vi.fn(), () => owned, alsoRemove);
    expect(alsoRemove).not.toHaveBeenCalled();
    second.emit('exit', 0, null);
    expect(alsoRemove).toHaveBeenCalledTimes(1);
  });
});
