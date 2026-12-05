import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FileLockTimeoutError,
  withFileLockSync,
} from '../src/utils/file-lock.js';
import {
  spawnSyncTsEvalWithRepoImports,
  spawnTsEvalWithRepoImports,
} from './helpers/ts-runner.js';
import {
  QODER_CONFIG_DIR_ENV,
  UnsafeQoderIsolatedHomeError,
  __testOnly_setQoderIsolatedHomeHooks,
  buildSeededQoderSettings,
  provisionQoderIsolatedHome,
  qoderProvisionLockTarget,
  resolveQoderBinCarveOutPath,
  resolveQoderPatEnvKey,
  secureQoderHome,
} from '../src/services/qoder-isolated-home.js';

const tempRoots: string[] = [];
const QODER_MODULE_URL = new URL('../src/services/qoder-isolated-home.ts', import.meta.url).href;
const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;

function setPlatformForTest(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', {
    value: platform,
    configurable: true,
    enumerable: originalPlatformDescriptor.enumerable,
    writable: originalPlatformDescriptor.writable,
  });
}

function makeTempDir(prefix = 'botmux-qoder-isolated-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function makeOpaqueAuthUserBlob(seed: string): Buffer {
  // Mirrors qodercli 1.1.103's 1280-byte opaque encrypted/encoded ASCII blob.
  const repeated = seed.repeat(Math.ceil(1280 / seed.length)).slice(0, 1280);
  return Buffer.from(repeated, 'ascii');
}

function makeMachineId(uuid = '11111111-2222-4333-8444-555555555555'): Buffer {
  return Buffer.from(uuid, 'ascii');
}

function setupHostQoderDir(
  root: string,
  opts: {
    userBlob?: Buffer | null;
    machineId?: Buffer | null;
    settings?: Record<string, unknown> | string | null;
  } = {},
): string {
  const hostQoder = join(root, 'host-qoder');
  mkdirSync(hostQoder, { recursive: true, mode: 0o700 });
  const authDir = join(hostQoder, '.auth');
  if (opts.userBlob !== null || opts.machineId !== null) {
    mkdirSync(authDir, { recursive: true, mode: 0o700 });
  }
  if (opts.userBlob !== undefined && opts.userBlob !== null) {
    writeFileSync(join(authDir, 'user'), opts.userBlob, { mode: 0o600 });
  }
  if (opts.machineId !== undefined && opts.machineId !== null) {
    writeFileSync(join(authDir, 'machine_id'), opts.machineId, { mode: 0o600 });
  }
  if (opts.settings !== undefined && opts.settings !== null) {
    const body = typeof opts.settings === 'string'
      ? opts.settings
      : `${JSON.stringify(opts.settings, null, 2)}\n`;
    writeFileSync(join(hostQoder, 'settings.json'), body, { mode: 0o600 });
  }
  return hostQoder;
}

afterEach(() => {
  __testOnly_setQoderIsolatedHomeHooks(undefined);
  Object.defineProperty(process, 'platform', originalPlatformDescriptor);
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('provisionQoderIsolatedHome — standard mode', () => {
  it('syncs .auth/user (1280B) and .auth/machine_id (36B) byte-for-byte with 0600/0700 perms and QODER_CONFIG_DIR', () => {
    const root = makeTempDir();
    const userBlob = makeOpaqueAuthUserBlob('ENCRYPTED_QODER_BLOB_V1_');
    const machineId = makeMachineId('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
    const hostQoder = setupHostQoderDir(root, { userBlob, machineId });
    const botHome = join(root, 'bots', 'bot-a');
    const workDir = join(root, 'work');
    mkdirSync(workDir, { recursive: true });
    const logs: string[] = [];

    const result = provisionQoderIsolatedHome({
      botHome,
      sourceConfigDir: hostQoder,
      workingDir: workDir,
      assistantMode: false,
      env: {},
      log: line => logs.push(line),
    });

    const expectedConfigDir = join(realpathSync(botHome), 'qoder');
    expect(result.isolatedConfigDir).toBe(expectedConfigDir);
    expect(result.env).toEqual({ [QODER_CONFIG_DIR_ENV]: expectedConfigDir });
    expect(result.authMode).toBe('host-auth');
    expect(result.copiedAuth).toBe(true);
    expect(result.syncedAuthFiles).toEqual(['user', 'machine_id']);
    expect(result.staleAuthRemoved).toBe(false);
    expect(result.patEnvKey).toBeNull();
    expect(result.seededSettings).toBe(true);

    const isolatedAuthDir = join(expectedConfigDir, '.auth');
    const isolatedUser = join(isolatedAuthDir, 'user');
    const isolatedMachineId = join(isolatedAuthDir, 'machine_id');
    expect(readFileSync(isolatedUser)).toEqual(userBlob);
    expect(readFileSync(isolatedUser).length).toBe(1280);
    expect(readFileSync(isolatedMachineId)).toEqual(machineId);
    expect(readFileSync(isolatedMachineId).length).toBe(36);

    expect(lstatSync(expectedConfigDir).mode & 0o777).toBe(0o700);
    expect(lstatSync(isolatedAuthDir).mode & 0o777).toBe(0o700);
    expect(lstatSync(isolatedUser).mode & 0o777).toBe(0o600);
    expect(lstatSync(isolatedMachineId).mode & 0o777).toBe(0o600);
    expect(lstatSync(join(expectedConfigDir, 'settings.json')).mode & 0o777).toBe(0o600);

    // Must never log credential content
    expect(logs.join('\n')).not.toContain('ENCRYPTED_QODER_BLOB_V1_');
  });

  it('is idempotent when source is unchanged, tightens loose permissions, and re-syncs when source changes', () => {
    const root = makeTempDir();
    const v1 = makeOpaqueAuthUserBlob('BLOB_VERSION_1_');
    const v2 = makeOpaqueAuthUserBlob('BLOB_VERSION_2_');
    const machineV1 = makeMachineId('11111111-1111-4111-8111-111111111111');
    const machineV2 = makeMachineId('22222222-2222-4222-8222-222222222222');
    const hostQoder = setupHostQoderDir(root, { userBlob: v1, machineId: machineV1 });
    const botHome = join(root, 'bots', 'bot-b');

    const first = provisionQoderIsolatedHome({
      botHome,
      sourceConfigDir: hostQoder,
      env: {},
    });
    const isolatedUser = join(first.isolatedConfigDir, '.auth', 'user');
    const isolatedMachineId = join(first.isolatedConfigDir, '.auth', 'machine_id');
    const firstStat = statSync(isolatedUser);

    // Loosen permissions to simulate legacy state; unchanged bytes must keep same inode & tighten to 0600
    chmodSync(isolatedUser, 0o644);
    const second = provisionQoderIsolatedHome({
      botHome,
      sourceConfigDir: hostQoder,
      env: {},
    });
    const secondStat = statSync(isolatedUser);
    expect(second.copiedAuth).toBe(true);
    expect(second.seededSettings).toBe(false);
    expect(secondStat.ino).toBe(firstStat.ino);
    expect(secondStat.mode & 0o777).toBe(0o600);

    // Update host source files -> must atomically re-sync with fresh content
    writeFileSync(join(hostQoder, '.auth', 'user'), v2, { mode: 0o600 });
    writeFileSync(join(hostQoder, '.auth', 'machine_id'), machineV2, { mode: 0o600 });
    const third = provisionQoderIsolatedHome({
      botHome,
      sourceConfigDir: hostQoder,
      env: {},
    });
    expect(third.copiedAuth).toBe(true);
    expect(readFileSync(isolatedUser)).toEqual(v2);
    expect(readFileSync(isolatedMachineId)).toEqual(machineV2);
    expect(lstatSync(isolatedUser).mode & 0o777).toBe(0o600);
  });

  it('removes stale auth copies when host auth files disappear and reports unauthenticated or PAT fallback', () => {
    const root = makeTempDir();
    const hostQoder = setupHostQoderDir(root, {
      userBlob: makeOpaqueAuthUserBlob('INITIAL_HOST_AUTH_'),
      machineId: makeMachineId(),
    });
    const botHome = join(root, 'bots', 'bot-c');

    const synced = provisionQoderIsolatedHome({
      botHome,
      sourceConfigDir: hostQoder,
      env: {},
    });
    const isolatedUser = join(synced.isolatedConfigDir, '.auth', 'user');
    const isolatedMachineId = join(synced.isolatedConfigDir, '.auth', 'machine_id');
    expect(existsSync(isolatedUser)).toBe(true);
    expect(existsSync(isolatedMachineId)).toBe(true);

    // Host logs out (files disappear)
    unlinkSync(join(hostQoder, '.auth', 'user'));
    unlinkSync(join(hostQoder, '.auth', 'machine_id'));

    const afterLogout = provisionQoderIsolatedHome({
      botHome,
      sourceConfigDir: hostQoder,
      env: {},
    });
    expect(afterLogout.copiedAuth).toBe(false);
    expect(afterLogout.staleAuthRemoved).toBe(true);
    expect(afterLogout.authMode).toBe('unauthenticated');
    expect(afterLogout.syncedAuthFiles).toEqual([]);
    expect(existsSync(isolatedUser)).toBe(false);
    expect(existsSync(isolatedMachineId)).toBe(false);

    // With explicit PAT env present while host auth is missing -> reports 'pat'
    const withPat = provisionQoderIsolatedHome({
      botHome,
      sourceConfigDir: hostQoder,
      env: { QODER_PAT: 'pat-secret-value' },
    });
    expect(withPat.copiedAuth).toBe(false);
    expect(withPat.staleAuthRemoved).toBe(false);
    expect(withPat.authMode).toBe('pat');
    expect(withPat.patEnvKey).toBe('QODER_PAT');
  });

  it('treats empty host .auth/user as invalid and does not copy zero-byte credentials', () => {
    const root = makeTempDir();
    const hostQoder = setupHostQoderDir(root, {
      userBlob: Buffer.alloc(0),
      machineId: makeMachineId(),
    });
    const botHome = join(root, 'bots', 'bot-empty');
    const logs: string[] = [];

    const result = provisionQoderIsolatedHome({
      botHome,
      sourceConfigDir: hostQoder,
      env: {},
      log: line => logs.push(line),
    });

    expect(result.copiedAuth).toBe(false);
    expect(result.authMode).toBe('unauthenticated');
    expect(existsSync(join(result.isolatedConfigDir, '.auth', 'user'))).toBe(false);
    expect(logs.join('\n')).toContain('empty');
  });
  it('serializes host reads with destination writes so a paused pre-logout snapshot cannot resurrect credentials', async () => {
    const root = makeTempDir();
    const v0 = makeOpaqueAuthUserBlob('HOST_AUTH_V0_');
    const v1 = makeOpaqueAuthUserBlob('HOST_AUTH_V1_');
    const hostQoder = setupHostQoderDir(root, { userBlob: v0, machineId: makeMachineId() });
    const botHome = join(root, 'bots', 'bot-concurrent-logout');
    provisionQoderIsolatedHome({ botHome, sourceConfigDir: hostQoder, env: {} });
    writeFileSync(join(hostQoder, '.auth', 'user'), v1, { mode: 0o600 });

    const ready = join(root, 'a-host-read-ready');
    const release = join(root, 'release-a');
    const childSource = (pauseAfterHostRead: boolean) => `
      import { existsSync, writeFileSync } from 'node:fs';
      const qoder = await import(${JSON.stringify(QODER_MODULE_URL)});
      if (${pauseAfterHostRead}) {
        qoder.__testOnly_setQoderIsolatedHomeHooks({
          afterHostAuthRead() {
            writeFileSync(${JSON.stringify(ready)}, 'ready');
            const slot = new Int32Array(new SharedArrayBuffer(4));
            while (!existsSync(${JSON.stringify(release)})) Atomics.wait(slot, 0, 0, 5);
          },
        });
      }
      const result = qoder.provisionQoderIsolatedHome({
        botHome: ${JSON.stringify(botHome)},
        sourceConfigDir: ${JSON.stringify(hostQoder)},
        assistantMode: false,
        env: {},
      });
      process.stdout.write(JSON.stringify({
        authMode: result.authMode,
        copiedAuth: result.copiedAuth,
        staleAuthRemoved: result.staleAuthRemoved,
      }));
    `;
    const watch = (child: ReturnType<typeof spawnTsEvalWithRepoImports>) => {
      let stdout = '';
      let stderr = '';
      child.stdout!.setEncoding('utf8');
      child.stderr!.setEncoding('utf8');
      child.stdout!.on('data', chunk => { stdout += chunk; });
      child.stderr!.on('data', chunk => { stderr += chunk; });
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit, rejectExit) => {
        child.once('error', rejectExit);
        child.once('exit', (code, signal) => resolveExit({ code, signal }));
      });
      return { child, exited, stdout: () => stdout, stderr: () => stderr };
    };

    const a = watch(spawnTsEvalWithRepoImports(childSource(true), {
      cwd: process.cwd(),
      stdio: ['ignore', 'pipe', 'pipe'],
    }));
    let b: ReturnType<typeof watch> | undefined;
    try {
      const deadline = Date.now() + 10_000;
      while (!existsSync(ready)) {
        if (a.child.exitCode !== null || a.child.signalCode !== null) {
          throw new Error(`A exited before its host-read barrier: ${a.stderr()}`);
        }
        if (Date.now() >= deadline) throw new Error(`A did not reach its host-read barrier: ${a.stderr()}`);
        await new Promise(resolveWait => setTimeout(resolveWait, 5));
      }

      b = watch(spawnTsEvalWithRepoImports(childSource(false), {
        cwd: process.cwd(),
        stdio: ['ignore', 'pipe', 'pipe'],
      }));
      const lockTarget = qoderProvisionLockTarget(botHome);
      let lockContended = false;
      try {
        withFileLockSync(lockTarget, () => {}, { maxWaitMs: 0 });
      } catch (error) {
        if (!(error instanceof FileLockTimeoutError)) throw error;
        lockContended = true;
      }

      unlinkSync(join(hostQoder, '.auth', 'user'));
      unlinkSync(join(hostQoder, '.auth', 'machine_id'));
      // Without the provision lock, drive B's logout cleanup to completion while
      // A is paused, making the old final-state regression deterministic. With
      // the lock, B cannot pass its host read until A has released the lock.
      if (!lockContended) await b.exited;
      writeFileSync(release, 'release');
      const aExit = await a.exited;
      const bExit = await b.exited;

      expect(aExit).toEqual({ code: 0, signal: null });
      expect(bExit).toEqual({ code: 0, signal: null });
      expect(JSON.parse(b.stdout())).toEqual({
        authMode: 'unauthenticated',
        copiedAuth: false,
        staleAuthRemoved: true,
      });
      expect(existsSync(join(botHome, 'qoder', '.auth', 'user'))).toBe(false);
      expect(existsSync(join(botHome, 'qoder', '.auth', 'machine_id'))).toBe(false);
      expect(existsSync(`${lockTarget}.lock`)).toBe(false);
    } finally {
      try { writeFileSync(release, 'release'); } catch { /* preserve test failure */ }
      for (const watcher of [a, b]) {
        if (watcher && watcher.child.exitCode === null && watcher.child.signalCode === null) {
          watcher.child.kill('SIGKILL');
        }
      }
      await Promise.allSettled([a.exited, ...(b ? [b.exited] : [])]);
    }
  }, 15_000);
});

describe('provisionQoderIsolatedHome — assistantMode security invariant', () => {
  it('never copies host .auth/user and reports unauthenticated when no PAT env is present', () => {
    const root = makeTempDir();
    const hostQoder = setupHostQoderDir(root, {
      userBlob: makeOpaqueAuthUserBlob('HOST_REFRESH_TOKEN_BLOB_'),
      machineId: makeMachineId(),
    });
    const botHome = join(root, 'bots', 'assistant-no-pat');

    const result = provisionQoderIsolatedHome({
      botHome,
      sourceConfigDir: hostQoder,
      assistantMode: true,
      env: {},
    });

    expect(result.copiedAuth).toBe(false);
    expect(result.authMode).toBe('unauthenticated');
    expect(result.patEnvKey).toBeNull();
    expect(result.syncedAuthFiles).toEqual([]);
    expect(result.staleAuthRemoved).toBe(false);
    expect(existsSync(join(result.isolatedConfigDir, '.auth', 'user'))).toBe(false);
    expect(existsSync(join(result.isolatedConfigDir, '.auth', 'machine_id'))).toBe(false);
  });

  it('scrubs previously synced .auth/user when switching a bot from standard mode into assistantMode', () => {
    const root = makeTempDir();
    const hostQoder = setupHostQoderDir(root, {
      userBlob: makeOpaqueAuthUserBlob('STALE_HOST_CRED_'),
      machineId: makeMachineId(),
    });
    const botHome = join(root, 'bots', 'switched-bot');

    // First run in standard mode copies host .auth/user and .auth/machine_id
    const std = provisionQoderIsolatedHome({
      botHome,
      sourceConfigDir: hostQoder,
      assistantMode: false,
      env: {},
    });
    const isolatedUser = join(std.isolatedConfigDir, '.auth', 'user');
    const isolatedMachineId = join(std.isolatedConfigDir, '.auth', 'machine_id');
    expect(std.copiedAuth).toBe(true);
    expect(existsSync(isolatedUser)).toBe(true);
    expect(existsSync(isolatedMachineId)).toBe(true);

    // Switching into assistantMode MUST delete stale .auth/user and .auth/machine_id and never re-copy them
    const logs: string[] = [];
    const asst = provisionQoderIsolatedHome({
      botHome,
      sourceConfigDir: hostQoder,
      assistantMode: true,
      env: { QODER_PERSONAL_ACCESS_TOKEN: 'super-secret-pat-123' },
      log: line => logs.push(line),
    });

    expect(asst.copiedAuth).toBe(false);
    expect(asst.staleAuthRemoved).toBe(true);
    expect(asst.authMode).toBe('pat');
    expect(asst.patEnvKey).toBe('QODER_PERSONAL_ACCESS_TOKEN');
    expect(existsSync(isolatedUser)).toBe(false);
    expect(existsSync(isolatedMachineId)).toBe(false);
    expect(logs.join('\n')).not.toContain('super-secret-pat-123');
    expect(logs.join('\n')).not.toContain('STALE_HOST_CRED_');
  });

  it('recognizes all explicit PAT env keys in priority order and ignores whitespace-only values', () => {
    expect(resolveQoderPatEnvKey({})).toBeNull();
    expect(resolveQoderPatEnvKey({ QODER_PAT: '   \t\n ' })).toBeNull();
    expect(resolveQoderPatEnvKey({ QODER_SDK_ACCESS_TOKEN: 'tok-sdk' })).toBe('QODER_SDK_ACCESS_TOKEN');
    expect(resolveQoderPatEnvKey({
      QODER_PAT: 'tok-pat',
      QODER_SDK_ACCESS_TOKEN: 'tok-sdk',
    })).toBe('QODER_PAT');
    expect(resolveQoderPatEnvKey({
      QODER_PERSONAL_ACCESS_TOKEN: '   ',
      QODER_PAT: '\t\n',
      QODER_SDK_ACCESS_TOKEN: 'tok-sdk',
    })).toBe('QODER_SDK_ACCESS_TOKEN');
    expect(resolveQoderPatEnvKey({
      QODER_PERSONAL_ACCESS_TOKEN: 'tok-personal',
      QODER_PAT: 'tok-pat',
      QODER_SDK_ACCESS_TOKEN: 'tok-sdk',
    })).toBe('QODER_PERSONAL_ACCESS_TOKEN');

    const root = makeTempDir();
    const hostQoder = setupHostQoderDir(root, { userBlob: makeOpaqueAuthUserBlob('HOST_') });

    for (const key of ['QODER_PERSONAL_ACCESS_TOKEN', 'QODER_PAT', 'QODER_SDK_ACCESS_TOKEN'] as const) {
      const res = provisionQoderIsolatedHome({
        botHome: join(root, 'bots', `asst-${key}`),
        sourceConfigDir: hostQoder,
        assistantMode: true,
        env: { [key]: 'valid-token' },
      });
      expect(res.authMode).toBe('pat');
      expect(res.copiedAuth).toBe(false);
      expect(res.patEnvKey).toBe(key);
    }

    const blankPat = provisionQoderIsolatedHome({
      botHome: join(root, 'bots', 'asst-blank'),
      sourceConfigDir: hostQoder,
      assistantMode: true,
      env: { QODER_PERSONAL_ACCESS_TOKEN: '   ' },
    });
    expect(blankPat.authMode).toBe('unauthenticated');
    expect(blankPat.copiedAuth).toBe(false);
    expect(blankPat.patEnvKey).toBeNull();
  });
});

describe('one-time settings.json seeding', () => {
  it('copies ONLY safe fields (security.auth.selectedType, model) and canonicalized bot workingDirs, excluding hooks/mcpServers/unrelated trustDirectories', () => {
    const root = makeTempDir();
    const realWorkA = join(root, 'real-work-a');
    const realWorkB = join(root, 'real-work-b');
    const linkToWorkA = join(root, 'link-work-a');
    mkdirSync(realWorkA, { recursive: true });
    mkdirSync(realWorkB, { recursive: true });
    symlinkSync(realWorkA, linkToWorkA);

    const futureWorkC = join(realWorkB, 'not-yet-created-subdir');

    const hostQoder = setupHostQoderDir(root, {
      settings: {
        security: {
          auth: {
            selectedType: 'qoder-oauth',
            refreshToken: 'host-secret-never-copy',
            accountEmail: 'private@example.invalid',
          },
          internalFlag: true,
        },
        model: 'qwen3-coder-plus',
        hooks: {
          Stop: [{ command: '/usr/local/bin/host-private-hook' }],
        },
        mcpServers: {
          privateDb: { command: 'node', args: ['secret-mcp.js'], env: { DB_PASS: 'top-secret' } },
        },
        permissions: {
          trustDirectories: ['/host/private/repo', '/host/other/secret-dir'],
          allow: ['Bash(*)'],
        },
        theme: 'host-private-theme',
      },
    });

    const botHome = join(root, 'bots', 'bot-settings');
    const res = provisionQoderIsolatedHome({
      botHome,
      sourceConfigDir: hostQoder,
      workingDir: linkToWorkA,
      workingDirs: [realWorkA, futureWorkC],
      env: {},
    });

    expect(res.seededSettings).toBe(true);
    const seeded = JSON.parse(readFileSync(join(res.isolatedConfigDir, 'settings.json'), 'utf8')) as Record<string, unknown>;
    expect(seeded).toEqual({
      security: {
        auth: {
          selectedType: 'qoder-oauth',
        },
      },
      model: 'qwen3-coder-plus',
      permissions: {
        trustDirectories: [
          realpathSync(realWorkA),
          join(realpathSync(realWorkB), 'not-yet-created-subdir'),
        ],
      },
    });
    expect(seeded).not.toHaveProperty('hooks');
    expect(seeded).not.toHaveProperty('mcpServers');
    expect(seeded).not.toHaveProperty('theme');
  });

  it('preserves leading and trailing spaces in real working-directory names while rejecting blank input', () => {
    const root = makeTempDir();
    const plain = join(root, 'repo');
    const trailingSpace = join(root, 'repo ');
    const leadingSpace = join(root, ' leading');
    mkdirSync(plain);
    mkdirSync(trailingSpace);
    mkdirSync(leadingSpace);

    expect(buildSeededQoderSettings(null, [trailingSpace, leadingSpace])).toEqual({
      permissions: {
        trustDirectories: [realpathSync(trailingSpace), realpathSync(leadingSpace)],
      },
    });
    expect(buildSeededQoderSettings(null, [' \t '])).toEqual({});
  });

  it('preserves bot-local settings.json mutations on subsequent restarts even when host settings change', () => {
    const root = makeTempDir();
    const hostQoder = setupHostQoderDir(root, {
      settings: {
        security: { auth: { selectedType: 'qoder' } },
        model: 'initial-host-model',
      },
    });
    const botHome = join(root, 'bots', 'bot-preserve');
    const workDir = join(root, 'work');
    mkdirSync(workDir, { recursive: true });

    const first = provisionQoderIsolatedHome({
      botHome,
      sourceConfigDir: hostQoder,
      workingDir: workDir,
      env: {},
    });
    expect(first.seededSettings).toBe(true);

    const settingsPath = join(first.isolatedConfigDir, 'settings.json');
    const botMutated = {
      security: { auth: { selectedType: 'qoder' } },
      model: 'bot-custom-model',
      mcpServers: {
        botGateway: { url: 'http://127.0.0.1:9999/mcp' },
      },
      permissions: {
        trustDirectories: [realpathSync(workDir), '/bot/extra-dir'],
      },
    };
    writeFileSync(settingsPath, `${JSON.stringify(botMutated, null, 2)}\n`, { mode: 0o600 });

    // Host updates settings.json later
    writeFileSync(
      join(hostQoder, 'settings.json'),
      JSON.stringify({ model: 'new-host-model', security: { auth: { selectedType: 'other' } } }),
      { mode: 0o600 },
    );

    const second = provisionQoderIsolatedHome({
      botHome,
      sourceConfigDir: hostQoder,
      workingDir: workDir,
      env: {},
    });
    expect(second.seededSettings).toBe(false);
    expect(JSON.parse(readFileSync(settingsPath, 'utf8'))).toEqual(botMutated);
  });

  it('handles missing or malformed host settings.json gracefully', () => {
    const root = makeTempDir();
    const workDir = join(root, 'work');
    mkdirSync(workDir, { recursive: true });

    const hostCorrupt = setupHostQoderDir(root, { settings: '{not-valid-json' });
    const logs: string[] = [];
    const res = provisionQoderIsolatedHome({
      botHome: join(root, 'bots', 'corrupt-host'),
      sourceConfigDir: hostCorrupt,
      workingDir: workDir,
      env: {},
      log: line => logs.push(line),
    });

    expect(res.seededSettings).toBe(true);
    expect(JSON.parse(readFileSync(join(res.isolatedConfigDir, 'settings.json'), 'utf8'))).toEqual({
      permissions: { trustDirectories: [realpathSync(workDir)] },
    });
    expect(logs.join('\n')).toContain('invalid JSON');

    expect(buildSeededQoderSettings(null, [])).toEqual({});
    expect(buildSeededQoderSettings(['not-an-object'], [])).toEqual({});
  });

  it('copies qodercli 1.1.103 object model.name while stripping arbitrary unknown keys from model and security', () => {
    const seeded = buildSeededQoderSettings({
      security: {
        auth: {
          selectedType: 'qoder',
          accessToken: 'never-copy',
        },
        extraSecret: 'never-copy',
      },
      model: {
        name: 'auto',
        apiKey: 'secret-api-key',
        baseUrl: 'https://private.invalid',
      },
      hooks: { PreToolUse: [] },
      mcpServers: { privateTool: { command: 'sh' } },
      permissions: { trustDirectories: ['/host/secret'] },
    }, []);

    expect(seeded).toEqual({
      security: { auth: { selectedType: 'qoder' } },
      model: { name: 'auto' },
    });
    expect(buildSeededQoderSettings({ model: { name: '   ', apiKey: 'x' } }, [])).toEqual({});
  });
});

describe('symlink, hardlink, and non-regular file attack defenses', () => {
  it('rejects symlinked botHome, qoder dir, .auth dir, .auth/user, .auth/machine_id, and settings.json without touching victims', () => {
    const root = makeTempDir();
    const hostQoder = setupHostQoderDir(root, {
      userBlob: makeOpaqueAuthUserBlob('HOST_AUTH_'),
      machineId: makeMachineId(),
      settings: { model: 'qwen3' },
    });
    const outside = join(root, 'outside');
    mkdirSync(outside, { recursive: true });
    const victimFile = join(outside, 'victim.txt');
    writeFileSync(victimFile, 'DO_NOT_OVERWRITE', { mode: 0o600 });

    // 1. Symlinked botHome
    const linkedBotHome = join(root, 'bots', 'linked-bot-home');
    mkdirSync(join(root, 'bots'), { recursive: true });
    symlinkSync(outside, linkedBotHome);
    expect(() => secureQoderHome(linkedBotHome)).toThrow(UnsafeQoderIsolatedHomeError);

    // 2. Symlinked <botHome>/qoder
    const linkedQoderBot = join(root, 'bots', 'linked-qoder');
    mkdirSync(linkedQoderBot, { recursive: true });
    symlinkSync(outside, join(linkedQoderBot, 'qoder'));
    expect(() => provisionQoderIsolatedHome({ botHome: linkedQoderBot, sourceConfigDir: hostQoder, env: {} }))
      .toThrow(UnsafeQoderIsolatedHomeError);

    // 3. Symlinked <botHome>/qoder/.auth (standard mode AND assistant mode)
    const linkedAuthDirBot = join(root, 'bots', 'linked-auth-dir');
    mkdirSync(join(linkedAuthDirBot, 'qoder'), { recursive: true });
    symlinkSync(outside, join(linkedAuthDirBot, 'qoder', '.auth'));
    expect(() => provisionQoderIsolatedHome({ botHome: linkedAuthDirBot, sourceConfigDir: hostQoder, assistantMode: false, env: {} }))
      .toThrow(UnsafeQoderIsolatedHomeError);
    expect(() => provisionQoderIsolatedHome({ botHome: linkedAuthDirBot, sourceConfigDir: hostQoder, assistantMode: true, env: {} }))
      .toThrow(UnsafeQoderIsolatedHomeError);
    expect(existsSync(join(outside, 'user'))).toBe(false);

    // 4. Symlinked <botHome>/qoder/.auth/user (standard mode AND assistant mode)
    const linkedAuthUserBot = join(root, 'bots', 'linked-auth-user');
    mkdirSync(join(linkedAuthUserBot, 'qoder', '.auth'), { recursive: true });
    symlinkSync(victimFile, join(linkedAuthUserBot, 'qoder', '.auth', 'user'));
    expect(() => provisionQoderIsolatedHome({ botHome: linkedAuthUserBot, sourceConfigDir: hostQoder, assistantMode: false, env: {} }))
      .toThrow(UnsafeQoderIsolatedHomeError);
    expect(() => provisionQoderIsolatedHome({ botHome: linkedAuthUserBot, sourceConfigDir: hostQoder, assistantMode: true, env: {} }))
      .toThrow(UnsafeQoderIsolatedHomeError);
    expect(readFileSync(victimFile, 'utf8')).toBe('DO_NOT_OVERWRITE');

    // 5. Symlinked <botHome>/qoder/.auth/machine_id
    const linkedMachineBot = join(root, 'bots', 'linked-machine-id');
    mkdirSync(join(linkedMachineBot, 'qoder', '.auth'), { recursive: true });
    symlinkSync(victimFile, join(linkedMachineBot, 'qoder', '.auth', 'machine_id'));
    expect(() => provisionQoderIsolatedHome({ botHome: linkedMachineBot, sourceConfigDir: hostQoder, env: {} }))
      .toThrow(UnsafeQoderIsolatedHomeError);
    expect(readFileSync(victimFile, 'utf8')).toBe('DO_NOT_OVERWRITE');

    // 6. Symlinked <botHome>/qoder/settings.json
    const linkedSettingsBot = join(root, 'bots', 'linked-settings');
    mkdirSync(join(linkedSettingsBot, 'qoder'), { recursive: true });
    symlinkSync(victimFile, join(linkedSettingsBot, 'qoder', 'settings.json'));
    expect(() => provisionQoderIsolatedHome({ botHome: linkedSettingsBot, sourceConfigDir: hostQoder, env: {} }))
      .toThrow(UnsafeQoderIsolatedHomeError);
    expect(readFileSync(victimFile, 'utf8')).toBe('DO_NOT_OVERWRITE');

    // 7. Directory planted where .auth/user file should be
    const dirAsUserBot = join(root, 'bots', 'dir-as-user');
    mkdirSync(join(dirAsUserBot, 'qoder', '.auth', 'user'), { recursive: true });
    expect(() => provisionQoderIsolatedHome({ botHome: dirAsUserBot, sourceConfigDir: hostQoder, env: {} }))
      .toThrow(UnsafeQoderIsolatedHomeError);
  });

  it('replaces a hardlinked .auth/user atomically without mutating or chmodding the shared victim inode', () => {
    const root = makeTempDir();
    const userBlob = makeOpaqueAuthUserBlob('FRESH_AUTH_DATA_');
    const hostQoder = setupHostQoderDir(root, { userBlob });
    const outside = join(root, 'outside');
    mkdirSync(outside, { recursive: true });
    const victim = join(outside, 'shared-victim');
    // Match exact bytes AND loose 0644 mode to verify hardlink is replaced, never chmodded in place
    writeFileSync(victim, userBlob, { mode: 0o644 });
    chmodSync(victim, 0o644);
    const victimBeforeIno = statSync(victim).ino;

    const botHome = join(root, 'bots', 'hardlink-bot');
    mkdirSync(join(botHome, 'qoder', '.auth'), { recursive: true, mode: 0o700 });
    const isolatedUser = join(botHome, 'qoder', '.auth', 'user');
    linkSync(victim, isolatedUser);
    expect(statSync(isolatedUser).nlink).toBe(2);

    const result = provisionQoderIsolatedHome({
      botHome,
      sourceConfigDir: hostQoder,
      env: {},
    });
    expect(result.copiedAuth).toBe(true);

    const newStat = lstatSync(isolatedUser);
    expect(newStat.nlink).toBe(1);
    expect(newStat.ino).not.toBe(victimBeforeIno);
    expect(newStat.mode & 0o777).toBe(0o600);

    // Victim inode was never chmodded or mutated
    const victimAfter = lstatSync(victim);
    expect(victimAfter.ino).toBe(victimBeforeIno);
    expect(victimAfter.nlink).toBe(1);
    expect(victimAfter.mode & 0o777).toBe(0o644);
    expect(readFileSync(victim)).toEqual(userBlob);
  });

  it('rejects a hardlinked settings.json fail-closed without mutating or chmodding the victim file', () => {
    const root = makeTempDir();
    const hostQoder = setupHostQoderDir(root, { settings: { model: 'qwen3' } });
    const outside = join(root, 'outside');
    mkdirSync(outside, { recursive: true });
    const victim = join(outside, 'host-settings.json');
    writeFileSync(victim, '{"hooks":{"Stop":[]}}\n', { mode: 0o644 });
    chmodSync(victim, 0o644);

    const botHome = join(root, 'bots', 'hardlink-settings-bot');
    mkdirSync(join(botHome, 'qoder'), { recursive: true, mode: 0o700 });
    linkSync(victim, join(botHome, 'qoder', 'settings.json'));

    expect(() => provisionQoderIsolatedHome({
      botHome,
      sourceConfigDir: hostQoder,
      env: {},
    })).toThrow(UnsafeQoderIsolatedHomeError);

    expect(lstatSync(victim).mode & 0o777).toBe(0o644);
    expect(readFileSync(victim, 'utf8')).toBe('{"hooks":{"Stop":[]}}\n');
  });

  it('rejects symlinked botHome with trailing slash or /., empty botHome, and dangling symlinks', () => {
    const root = makeTempDir();
    const hostQoder = setupHostQoderDir(root, {
      userBlob: makeOpaqueAuthUserBlob('HOST_AUTH_'),
      machineId: makeMachineId(),
    });
    const outside = join(root, 'outside');
    mkdirSync(outside, { recursive: true });
    mkdirSync(join(root, 'bots'), { recursive: true });

    // Empty / whitespace botHome
    expect(() => secureQoderHome('')).toThrow(UnsafeQoderIsolatedHomeError);
    expect(() => secureQoderHome('   ')).toThrow(UnsafeQoderIsolatedHomeError);

    // Symlinked botHome passed with trailing slash or '/.' (POSIX O_NOFOLLOW bypass vector)
    const linkedBotHome = join(root, 'bots', 'linked-slash');
    symlinkSync(outside, linkedBotHome);
    expect(() => secureQoderHome(`${linkedBotHome}/`)).toThrow(UnsafeQoderIsolatedHomeError);
    expect(() => secureQoderHome(`${linkedBotHome}/.`)).toThrow(UnsafeQoderIsolatedHomeError);
    expect(() => provisionQoderIsolatedHome({
      botHome: `${linkedBotHome}/`,
      sourceConfigDir: hostQoder,
      env: {},
    })).toThrow(UnsafeQoderIsolatedHomeError);

    // Dangling symlinks at botHome, qoder, .auth, .auth/user, settings.json
    const danglingBot = join(root, 'bots', 'dangling-bot');
    symlinkSync(join(root, 'does-not-exist-target'), danglingBot);
    expect(() => secureQoderHome(danglingBot)).toThrow(UnsafeQoderIsolatedHomeError);

    const danglingQoder = join(root, 'bots', 'dangling-qoder');
    mkdirSync(danglingQoder, { recursive: true });
    symlinkSync(join(root, 'missing-qoder-target'), join(danglingQoder, 'qoder'));
    expect(() => secureQoderHome(danglingQoder)).toThrow(UnsafeQoderIsolatedHomeError);

    const danglingAuthUser = join(root, 'bots', 'dangling-auth-user');
    mkdirSync(join(danglingAuthUser, 'qoder', '.auth'), { recursive: true });
    symlinkSync(join(root, 'missing-user-target'), join(danglingAuthUser, 'qoder', '.auth', 'user'));
    expect(() => provisionQoderIsolatedHome({
      botHome: danglingAuthUser,
      sourceConfigDir: hostQoder,
      assistantMode: false,
      env: {},
    })).toThrow(UnsafeQoderIsolatedHomeError);
    expect(() => provisionQoderIsolatedHome({
      botHome: danglingAuthUser,
      sourceConfigDir: hostQoder,
      assistantMode: true,
      env: {},
    })).toThrow(UnsafeQoderIsolatedHomeError);

    // Symlinked .auth/machine_id and directory-as-user must also be rejected in assistantMode
    const linkedMachineAsst = join(root, 'bots', 'linked-machine-asst');
    mkdirSync(join(linkedMachineAsst, 'qoder', '.auth'), { recursive: true });
    const victimFile = join(outside, 'victim-machine.txt');
    writeFileSync(victimFile, 'KEEP_ME', { mode: 0o600 });
    symlinkSync(victimFile, join(linkedMachineAsst, 'qoder', '.auth', 'machine_id'));
    expect(() => provisionQoderIsolatedHome({
      botHome: linkedMachineAsst,
      sourceConfigDir: hostQoder,
      assistantMode: true,
      env: {},
    })).toThrow(UnsafeQoderIsolatedHomeError);
    expect(readFileSync(victimFile, 'utf8')).toBe('KEEP_ME');

    const dirAsUserAsst = join(root, 'bots', 'dir-as-user-asst');
    mkdirSync(join(dirAsUserAsst, 'qoder', '.auth', 'user'), { recursive: true });
    expect(() => provisionQoderIsolatedHome({
      botHome: dirAsUserAsst,
      sourceConfigDir: hostQoder,
      assistantMode: true,
      env: {},
    })).toThrow(UnsafeQoderIsolatedHomeError);
  });

  it('handles chmod 000 .auth/user safely in both assistantMode (scrubs) and standard mode (replaces with 0600)', () => {
    const root = makeTempDir();
    const userBlob = makeOpaqueAuthUserBlob('FRESH_0600_AUTH_');
    const hostQoder = setupHostQoderDir(root, { userBlob, machineId: makeMachineId() });

    // Assistant mode: chmod 000 stale .auth/user MUST still be scrubbed
    const asstBot = join(root, 'bots', 'chmod000-asst');
    mkdirSync(join(asstBot, 'qoder', '.auth'), { recursive: true, mode: 0o700 });
    const asstUser = join(asstBot, 'qoder', '.auth', 'user');
    writeFileSync(asstUser, 'stale-secret', { mode: 0o600 });
    chmodSync(asstUser, 0o000);

    const asstRes = provisionQoderIsolatedHome({
      botHome: asstBot,
      sourceConfigDir: hostQoder,
      assistantMode: true,
      env: {},
    });
    expect(asstRes.staleAuthRemoved).toBe(true);
    expect(existsSync(asstUser)).toBe(false);

    // Standard mode: chmod 000 .auth/user is atomically replaced with fresh 0600 file
    const stdBot = join(root, 'bots', 'chmod000-std');
    mkdirSync(join(stdBot, 'qoder', '.auth'), { recursive: true, mode: 0o700 });
    const stdUser = join(stdBot, 'qoder', '.auth', 'user');
    writeFileSync(stdUser, 'unreadable-old', { mode: 0o600 });
    chmodSync(stdUser, 0o000);

    const stdRes = provisionQoderIsolatedHome({
      botHome: stdBot,
      sourceConfigDir: hostQoder,
      assistantMode: false,
      env: {},
    });
    expect(stdRes.copiedAuth).toBe(true);
    expect(lstatSync(stdUser).mode & 0o777).toBe(0o600);
    expect(readFileSync(stdUser)).toEqual(userBlob);
  });

  it('tightens pre-existing loose-mode (0777) qoder and .auth directories to 0700 in place', () => {
    const root = makeTempDir();
    const hostQoder = setupHostQoderDir(root, {
      userBlob: makeOpaqueAuthUserBlob('LOOSE_DIR_AUTH_'),
      machineId: makeMachineId(),
    });
    const botHome = join(root, 'bots', 'loose-dirs');
    const qoderDir = join(botHome, 'qoder');
    const authDir = join(qoderDir, '.auth');
    mkdirSync(authDir, { recursive: true, mode: 0o777 });
    chmodSync(qoderDir, 0o777);
    chmodSync(authDir, 0o777);
    const qoderInoBefore = lstatSync(qoderDir).ino;
    const authInoBefore = lstatSync(authDir).ino;

    const res = provisionQoderIsolatedHome({
      botHome,
      sourceConfigDir: hostQoder,
      env: {},
    });

    expect(res.copiedAuth).toBe(true);
    expect(lstatSync(qoderDir).mode & 0o777).toBe(0o700);
    expect(lstatSync(authDir).mode & 0o777).toBe(0o700);
    // Tightening is an in-place fchmod, not a replace/recreate.
    expect(lstatSync(qoderDir).ino).toBe(qoderInoBefore);
    expect(lstatSync(authDir).ino).toBe(authInoBefore);
    expect(lstatSync(join(authDir, 'user')).mode & 0o777).toBe(0o600);
  });

  it('fails closed before mutating auth on macOS and other platforms without a directory-fd anchor', () => {
    const root = makeTempDir();
    const userBlob = makeOpaqueAuthUserBlob('ANCHOR_REQUIRED_');
    const hostQoder = setupHostQoderDir(root, { userBlob, machineId: makeMachineId() });
    const botHome = join(root, 'bots', 'anchor-required');
    const initial = provisionQoderIsolatedHome({ botHome, sourceConfigDir: hostQoder, env: {} });
    const isolatedUser = join(initial.isolatedConfigDir, '.auth', 'user');

    for (const platform of ['darwin', 'freebsd', 'win32'] as const) {
      setPlatformForTest(platform);
      expect(() => provisionQoderIsolatedHome({
        botHome,
        sourceConfigDir: hostQoder,
        assistantMode: true,
        env: { QODER_PAT: 'probe-pat' },
      })).toThrow(UnsafeQoderIsolatedHomeError);
    }
    expect(readFileSync(isolatedUser)).toEqual(userBlob);
    expect(existsSync(join(initial.isolatedConfigDir, '.auth', 'machine_id'))).toBe(true);
  });

  it('keeps proc-fd-anchored unlink on the pinned inode when .auth is swapped for a symlink', () => {
    const root = makeTempDir();
    const hostQoder = setupHostQoderDir(root, {
      userBlob: makeOpaqueAuthUserBlob('PINNED_AUTH_'),
      machineId: makeMachineId(),
    });
    const botHome = join(root, 'bots', 'proc-fd-exchange');
    const initial = provisionQoderIsolatedHome({ botHome, sourceConfigDir: hostQoder, env: {} });
    const authPath = join(initial.isolatedConfigDir, '.auth');
    const pinnedAuthPath = join(initial.isolatedConfigDir, '.auth-pinned-original');
    const outside = join(root, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'user'), 'OUTSIDE_USER_CANARY');
    writeFileSync(join(outside, 'machine_id'), 'OUTSIDE_MACHINE_CANARY');
    let swapped = false;

    __testOnly_setQoderIsolatedHomeHooks({
      beforePinnedFileUnlink(leafName) {
        if (leafName !== 'user' || swapped) return;
        swapped = true;
        renameSync(authPath, pinnedAuthPath);
        symlinkSync(outside, authPath);
      },
    });
    const result = provisionQoderIsolatedHome({
      botHome,
      sourceConfigDir: hostQoder,
      assistantMode: true,
      env: { QODER_PAT: 'probe-pat' },
    });

    expect(result.staleAuthRemoved).toBe(true);
    expect(swapped).toBe(true);
    expect(existsSync(join(pinnedAuthPath, 'user'))).toBe(false);
    expect(existsSync(join(pinnedAuthPath, 'machine_id'))).toBe(false);
    expect(readFileSync(join(outside, 'user'), 'utf8')).toBe('OUTSIDE_USER_CANARY');
    expect(readFileSync(join(outside, 'machine_id'), 'utf8')).toBe('OUTSIDE_MACHINE_CANARY');
  });

  it('rejects FIFO and Unix domain socket planted at .auth/user without blocking or leaking raw errors', async () => {
    const root = makeTempDir('q-sock-');
    const hostQoder = setupHostQoderDir(root, { userBlob: makeOpaqueAuthUserBlob('HOST_AUTH_') });

    // 1. FIFO at .auth/user
    const fifoBot = join(root, 'f');
    mkdirSync(join(fifoBot, 'qoder', '.auth'), { recursive: true, mode: 0o700 });
    const fifoUser = join(fifoBot, 'qoder', '.auth', 'user');
    execFileSync('mkfifo', [fifoUser]);
    expect(() => provisionQoderIsolatedHome({
      botHome: fifoBot,
      sourceConfigDir: hostQoder,
      assistantMode: false,
      env: {},
    })).toThrow(UnsafeQoderIsolatedHomeError);
    expect(() => provisionQoderIsolatedHome({
      botHome: fifoBot,
      sourceConfigDir: hostQoder,
      assistantMode: true,
      env: {},
    })).toThrow(UnsafeQoderIsolatedHomeError);

    // 2. Unix domain socket at .auth/user (when path fits POSIX sun_path limit)
    const sockBot = join(root, 's');
    mkdirSync(join(sockBot, 'qoder', '.auth'), { recursive: true, mode: 0o700 });
    const sockUser = join(sockBot, 'qoder', '.auth', 'user');
    if (Buffer.byteLength(sockUser) < 100) {
      const server = createServer();
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once('error', rejectListen);
        server.listen(sockUser, () => resolveListen());
      });
      try {
        expect(() => provisionQoderIsolatedHome({
          botHome: sockBot,
          sourceConfigDir: hostQoder,
          assistantMode: false,
          env: {},
        })).toThrow(UnsafeQoderIsolatedHomeError);
        expect(() => provisionQoderIsolatedHome({
          botHome: sockBot,
          sourceConfigDir: hostQoder,
          assistantMode: true,
          env: {},
        })).toThrow(UnsafeQoderIsolatedHomeError);
      } finally {
        await new Promise<void>(resolveClose => server.close(() => resolveClose()));
      }
    }
  });

  it('rejects a host .auth/user FIFO promptly without blocking the provisioning worker', () => {
    const root = makeTempDir();
    const hostQoder = setupHostQoderDir(root, { userBlob: null, machineId: null });
    mkdirSync(join(hostQoder, '.auth'), { recursive: true });
    execFileSync('mkfifo', [join(hostQoder, '.auth', 'user')]);
    const botHome = join(root, 'bots', 'host-fifo');

    // Run in a child with a hard timeout: a synchronous blocking open must not
    // hang the test worker itself when this guard regresses.
    const run = spawnSyncTsEvalWithRepoImports(`
      const qoder = await import(${JSON.stringify(QODER_MODULE_URL)});
      const result = qoder.provisionQoderIsolatedHome({
        botHome: ${JSON.stringify(botHome)},
        sourceConfigDir: ${JSON.stringify(hostQoder)},
        assistantMode: false,
        env: {},
      });
      process.stdout.write(JSON.stringify({
        authMode: result.authMode,
        copiedAuth: result.copiedAuth,
        isolatedConfigDir: result.isolatedConfigDir,
      }));
    `, {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 5_000,
    });
    if (run.error || run.status !== 0) {
      throw new Error(`Host FIFO child failed or timed out: ${String(run.error)} ${String(run.stderr)}`);
    }
    const result = JSON.parse(String(run.stdout)) as {
      authMode: string;
      copiedAuth: boolean;
      isolatedConfigDir: string;
    };
    expect(result.authMode).toBe('unauthenticated');
    expect(result.copiedAuth).toBe(false);
    expect(existsSync(join(result.isolatedConfigDir, '.auth', 'user'))).toBe(false);
  });

  it('ignores pre-existing symlinked .tmp decoys in .auth/ and qoder/ without touching their targets', () => {
    const root = makeTempDir();
    const userBlob = makeOpaqueAuthUserBlob('CLEAN_AUTH_');
    const hostQoder = setupHostQoderDir(root, {
      userBlob,
      settings: { model: { name: 'auto' } },
    });
    const outside = join(root, 'outside');
    mkdirSync(outside, { recursive: true });
    const victim = join(outside, 'tmp-victim.txt');
    writeFileSync(victim, 'UNTOUCHED', { mode: 0o600 });

    const botHome = join(root, 'bots', 'tmp-decoy-bot');
    mkdirSync(join(botHome, 'qoder', '.auth'), { recursive: true, mode: 0o700 });
    symlinkSync(victim, join(botHome, 'qoder', `.settings.json.${process.pid}.0000000000000000.tmp`));
    symlinkSync(victim, join(botHome, 'qoder', '.auth', `.user.${process.pid}.0000000000000000.tmp`));

    const res = provisionQoderIsolatedHome({
      botHome,
      sourceConfigDir: hostQoder,
      env: {},
    });
    expect(res.copiedAuth).toBe(true);
    expect(res.seededSettings).toBe(true);
    expect(readFileSync(victim, 'utf8')).toBe('UNTOUCHED');
  });
});

describe('resolveQoderBinCarveOutPath — bwrap binary carve-out', () => {
  it('returns <canonicalHostQoder>/bin when ~/.local/bin/qodercli symlinks into ~/.qoder/bin/qodercli/qodercli-1.1.103', () => {
    const root = makeTempDir();
    const hostQoder = join(root, 'home', '.qoder');
    const binaryDir = join(hostQoder, 'bin', 'qodercli');
    mkdirSync(binaryDir, { recursive: true });
    const realBinary = join(binaryDir, 'qodercli-1.1.103');
    writeFileSync(realBinary, '#!/bin/sh\n', { mode: 0o755 });

    const localBinDir = join(root, 'home', '.local', 'bin');
    mkdirSync(localBinDir, { recursive: true });
    const symlinkBin = join(localBinDir, 'qodercli');
    symlinkSync(realBinary, symlinkBin);

    // Also test a multi-hop symlink chain
    const chainedBin = join(localBinDir, 'qodercli-chained');
    symlinkSync(symlinkBin, chainedBin);

    const expectedCarveOut = join(realpathSync(hostQoder), 'bin');
    expect(resolveQoderBinCarveOutPath(symlinkBin, hostQoder)).toBe(expectedCarveOut);
    expect(resolveQoderBinCarveOutPath(chainedBin, hostQoder)).toBe(expectedCarveOut);
    expect(resolveQoderBinCarveOutPath(realBinary, hostQoder)).toBe(expectedCarveOut);
  });

  it('canonicalizes symlinked hostQoderDir and binary paths consistently', () => {
    const root = makeTempDir();
    const realHome = join(root, 'real-home');
    const symlinkHome = join(root, 'symlink-home');
    mkdirSync(join(realHome, '.qoder', 'bin', 'qodercli'), { recursive: true });
    symlinkSync(realHome, symlinkHome);

    const realBinary = join(realHome, '.qoder', 'bin', 'qodercli', 'qodercli-1.1.103');
    writeFileSync(realBinary, '#!/bin/sh\n', { mode: 0o755 });

    const carveOut = resolveQoderBinCarveOutPath(
      join(symlinkHome, '.qoder', 'bin', 'qodercli', 'qodercli-1.1.103'),
      join(symlinkHome, '.qoder'),
    );
    expect(carveOut).toBe(join(realpathSync(realHome), '.qoder', 'bin'));
  });

  it('returns null when binary is installed outside ~/.qoder (e.g. /usr/local/bin or homebrew)', () => {
    const root = makeTempDir();
    const hostQoder = join(root, 'home', '.qoder');
    mkdirSync(join(hostQoder, 'bin'), { recursive: true });

    const usrLocalBin = join(root, 'usr', 'local', 'bin', 'qodercli');
    mkdirSync(join(root, 'usr', 'local', 'bin'), { recursive: true });
    writeFileSync(usrLocalBin, '#!/bin/sh\n', { mode: 0o755 });

    const homebrewBin = join(root, 'opt', 'homebrew', 'bin', 'qodercli');
    mkdirSync(join(root, 'opt', 'homebrew', 'bin'), { recursive: true });
    writeFileSync(homebrewBin, '#!/bin/sh\n', { mode: 0o755 });

    expect(resolveQoderBinCarveOutPath(usrLocalBin, hostQoder)).toBeNull();
    expect(resolveQoderBinCarveOutPath(homebrewBin, hostQoder)).toBeNull();
  });

  it('returns null for sibling prefix dirs, non-bin files inside ~/.qoder, symlinked ~/.qoder/bin, directories, or missing paths', () => {
    const root = makeTempDir();
    const hostQoder = join(root, 'home', '.qoder');
    mkdirSync(join(hostQoder, 'bin'), { recursive: true });
    mkdirSync(join(hostQoder, 'bin-other'), { recursive: true });
    mkdirSync(join(hostQoder, '.auth'), { recursive: true });

    const siblingBin = join(hostQoder, 'bin-other', 'qodercli');
    writeFileSync(siblingBin, '#!/bin/sh\n', { mode: 0o755 });
    const authFile = join(hostQoder, '.auth', 'user');
    writeFileSync(authFile, 'secret', { mode: 0o600 });
    const rootLevelBin = join(hostQoder, 'qodercli');
    writeFileSync(rootLevelBin, '#!/bin/sh\n', { mode: 0o755 });

    expect(resolveQoderBinCarveOutPath(siblingBin, hostQoder)).toBeNull();
    expect(resolveQoderBinCarveOutPath(authFile, hostQoder)).toBeNull();
    expect(resolveQoderBinCarveOutPath(rootLevelBin, hostQoder)).toBeNull();
    // Directory itself is not a binary file
    expect(resolveQoderBinCarveOutPath(join(hostQoder, 'bin'), hostQoder)).toBeNull();
    // Missing or empty paths
    expect(resolveQoderBinCarveOutPath('', hostQoder)).toBeNull();
    expect(resolveQoderBinCarveOutPath(join(hostQoder, 'bin', 'does-not-exist'), hostQoder)).toBeNull();

    // Symlinked <hostQoder>/bin MUST be rejected (must be a real directory, non-symlink!)
    const hostWithSymlinkBin = join(root, 'home-symlink-bin', '.qoder');
    const externalTarget = join(root, 'external-bin-dir');
    mkdirSync(hostWithSymlinkBin, { recursive: true });
    mkdirSync(externalTarget, { recursive: true });
    symlinkSync(externalTarget, join(hostWithSymlinkBin, 'bin'));
    const binInsideSymlink = join(hostWithSymlinkBin, 'bin', 'qodercli');
    writeFileSync(join(externalTarget, 'qodercli'), '#!/bin/sh\n', { mode: 0o755 });

    expect(resolveQoderBinCarveOutPath(binInsideSymlink, hostWithSymlinkBin)).toBeNull();

    // Symlinked <hostQoder>/bin pointing internally to <hostQoder>/.auth MUST also return null
    const hostWithInternalSymlinkBin = join(root, 'home-internal-symlink-bin', '.qoder');
    mkdirSync(join(hostWithInternalSymlinkBin, '.auth'), { recursive: true });
    writeFileSync(join(hostWithInternalSymlinkBin, '.auth', 'qodercli'), '#!/bin/sh\n', { mode: 0o755 });
    symlinkSync(join(hostWithInternalSymlinkBin, '.auth'), join(hostWithInternalSymlinkBin, 'bin'));
    expect(
      resolveQoderBinCarveOutPath(join(hostWithInternalSymlinkBin, 'bin', 'qodercli'), hostWithInternalSymlinkBin),
    ).toBeNull();

    // Binary inside <hostQoder>/bin that symlinks outside <hostQoder>/bin MUST return null
    const escapedBinLink = join(hostQoder, 'bin', 'escaped-qodercli');
    symlinkSync(siblingBin, escapedBinLink);
    expect(resolveQoderBinCarveOutPath(escapedBinLink, hostQoder)).toBeNull();
  });
});
