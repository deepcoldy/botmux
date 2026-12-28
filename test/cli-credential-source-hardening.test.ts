import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  claudeAuthOverrideKeys,
  claudeKeychainServiceName,
  claudeSettingsAuthOverrides,
  credentialSourceStampPath,
  mergePreservedClaudeCredentialKeys,
  nonAccountClaudeCredentialKeys,
  normalizeCredentialsSourceDir,
  planClaudeAccountStateReconciliation,
  provisionClaudeCredentialSourceForColdSpawn,
  purgeClaudeKeychainCredential,
  readBoundedRegularFile,
  readCredentialSource,
  readCredentialSourceStamp,
  writeCredentialSourceStamp,
  writeFileAtomic0600,
} from '../src/services/cli-credential-source.js';

const dirs: string[] = [];

function makeTempDir(prefix = 'botmux-cred-hardening-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function makeFifo(fifoPath: string): boolean {
  if (process.platform === 'win32') return false;
  const res = spawnSync('mkfifo', [fifoPath], { encoding: 'utf-8' });
  return res.status === 0;
}

afterEach(() => {
  for (const d of dirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

const VALID_CRED = JSON.stringify({
  claudeAiOauth: { accessToken: 'at-account-b', refreshToken: 'rt-account-b', expiresAt: 1 },
});

describe('symlink and intermediate directory confinement', () => {
  it('refuses a symlinked <sourceDir>/claude directory in readCredentialSource', () => {
    const shared = makeTempDir();
    const sharedClaude = join(shared, 'shared-claude');
    mkdirSync(sharedClaude, { recursive: true });
    writeFileSync(join(sharedClaude, '.credentials.json'), VALID_CRED);

    const sourceDir = makeTempDir();
    symlinkSync(sharedClaude, join(sourceDir, 'claude'));

    expect(() => readCredentialSource(sourceDir, 'claude')).toThrow(/not a real directory/);
  });

  it('refuses a symlinked <sourceDir>/claude directory in planClaudeAccountStateReconciliation while allowing ENOENT', () => {
    const botDir = makeTempDir();
    const statePath = join(botDir, '.claude.json');
    writeFileSync(statePath, JSON.stringify({ oauthAccount: { emailAddress: 'old@a' } }));

    // Absent <sourceDir>/claude remains compatible (optional .claude.json absent).
    const emptySource = makeTempDir();
    const absentPlan = planClaudeAccountStateReconciliation(statePath, emptySource);
    absentPlan.commit();
    expect(JSON.parse(readFileSync(statePath, 'utf-8'))).not.toHaveProperty('oauthAccount');

    // Symlinked <sourceDir>/claude must fail closed.
    const external = makeTempDir();
    writeFileSync(join(external, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'host@h' } }));
    const symlinkSource = makeTempDir();
    symlinkSync(external, join(symlinkSource, 'claude'));

    expect(() => planClaudeAccountStateReconciliation(statePath, symlinkSource)).toThrow(/not a real directory/);
  });

  it('refuses symlinked claudeDataDir during preflight and commit of state reconciliation', () => {
    const sourceDir = makeTempDir();
    mkdirSync(join(sourceDir, 'claude'));
    writeFileSync(join(sourceDir, 'claude', '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'b@b' } }));

    const hostDir = makeTempDir();
    const hostStatePath = join(hostDir, '.claude.json');
    const hostPayload = JSON.stringify({
      oauthAccount: { emailAddress: 'host@a' },
      mcpServers: { secretHostMcp: { token: 'host-secret' } },
    });
    writeFileSync(hostStatePath, hostPayload);

    // Case 1: claudeDataDir is already a symlink before preflight.
    const botRoot1 = makeTempDir();
    const linkedClaudeDir1 = join(botRoot1, 'claude');
    symlinkSync(hostDir, linkedClaudeDir1);
    expect(() => planClaudeAccountStateReconciliation(join(linkedClaudeDir1, '.claude.json'), sourceDir))
      .toThrow(/not a real directory/);
    expect(readFileSync(hostStatePath, 'utf-8')).toBe(hostPayload);

    // Case 2: claudeDataDir is a real dir at preflight, then swapped to a symlink before commit().
    const botRoot2 = makeTempDir();
    const claudeDir2 = join(botRoot2, 'claude');
    mkdirSync(claudeDir2);
    const statePath2 = join(claudeDir2, '.claude.json');
    writeFileSync(statePath2, JSON.stringify({ projects: { '/bot': {} } }));

    const plan = planClaudeAccountStateReconciliation(statePath2, sourceDir);
    rmSync(claudeDir2, { recursive: true, force: true });
    symlinkSync(hostDir, claudeDir2);

    expect(() => plan.commit()).toThrow(/not a real directory/);
    expect(readFileSync(hostStatePath, 'utf-8')).toBe(hostPayload);
  });

  it('does not exfiltrate host state when commit() encounters a late leaf symlink at statePath', () => {
    const sourceDir = makeTempDir();
    mkdirSync(join(sourceDir, 'claude'));
    writeFileSync(join(sourceDir, 'claude', '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'b@b' } }));

    const hostDir = makeTempDir();
    const hostStatePath = join(hostDir, '.claude.json');
    const hostPayload = JSON.stringify({ mcpServers: { hostOnly: { secret: 'do-not-leak' } } });
    writeFileSync(hostStatePath, hostPayload);

    const botDir = makeTempDir();
    const statePath = join(botDir, '.claude.json');
    writeFileSync(statePath, JSON.stringify({ projects: { '/safe': {} } }));

    const plan = planClaudeAccountStateReconciliation(statePath, sourceDir);
    rmSync(statePath);
    symlinkSync(hostStatePath, statePath);

    plan.commit();

    expect(lstatSync(statePath).isSymbolicLink()).toBe(false);
    const written = JSON.parse(readFileSync(statePath, 'utf-8')) as Record<string, unknown>;
    expect(written).toEqual({
      projects: { '/safe': {} },
      oauthAccount: { emailAddress: 'b@b' },
    });
    expect(written).not.toHaveProperty('mcpServers');
    expect(readFileSync(hostStatePath, 'utf-8')).toBe(hostPayload);
  });

  it('refuses commit() when the state directory is replaced by another real directory after planning', () => {
    const sourceDir = makeTempDir();
    mkdirSync(join(sourceDir, 'claude'));
    writeFileSync(join(sourceDir, 'claude', '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'b@b' } }));

    const botRoot = makeTempDir();
    const stateDir = join(botRoot, 'claude');
    mkdirSync(stateDir);
    const statePath = join(stateDir, '.claude.json');
    writeFileSync(statePath, JSON.stringify({ projects: { '/safe': {} } }));

    const replacementDir = join(botRoot, 'claude-replacement');
    mkdirSync(replacementDir);

    const plan = planClaudeAccountStateReconciliation(statePath, sourceDir);
    // Replace the state directory with a different real directory (not a symlink).
    renameSync(stateDir, join(botRoot, 'claude-original'));
    renameSync(replacementDir, stateDir);

    expect(() => plan.commit()).toThrow(/changed during reconciliation/);
    // Nothing is published into the replacement directory.
    expect(existsSync(join(stateDir, '.claude.json'))).toBe(false);
  });

  it('binds the commit state write to the preflight identity after the latest read', () => {
    const sourceDir = makeTempDir();
    mkdirSync(join(sourceDir, 'claude'));
    writeFileSync(join(sourceDir, 'claude', '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'b@b' } }));

    const botRoot = makeTempDir();
    const stateDir = join(botRoot, 'claude');
    mkdirSync(stateDir);
    const statePath = join(stateDir, '.claude.json');
    writeFileSync(statePath, JSON.stringify({ projects: { '/safe': {} } }));

    const replacementDir = join(botRoot, 'claude-replacement');
    mkdirSync(replacementDir);

    const plan = planClaudeAccountStateReconciliation(statePath, sourceDir, {
      afterLatestStateRead: () => {
        // Swap after commit's own identity check and latest-state read, right
        // before the atomic write.
        renameSync(stateDir, join(botRoot, 'claude-original'));
        renameSync(replacementDir, stateDir);
      },
    });

    expect(() => plan.commit()).toThrow(/changed since preflight/);
    // The state write must not re-baseline onto the replacement directory.
    expect(readdirSync(stateDir)).toEqual([]);
    expect(existsSync(join(stateDir, '.claude.json'))).toBe(false);
  });

  it('refuses cold spawn when sandboxed .credentials.json is a symlink to a host JSON file', () => {
    const sourceDir = makeTempDir();
    mkdirSync(join(sourceDir, 'claude'));
    writeFileSync(join(sourceDir, 'claude', '.credentials.json'), VALID_CRED);

    const hostDir = makeTempDir();
    const hostSecretPath = join(hostDir, 'host-creds.json');
    const hostSecret = JSON.stringify({
      claudeAiOauth: { accessToken: 'host-token' },
      mcpOAuth: { internalServer: { accessToken: 'host-mcp-secret' } },
    });
    writeFileSync(hostSecretPath, hostSecret);

    const botDir = makeTempDir();
    const claudeDataDir = join(botDir, 'claude');
    mkdirSync(claudeDataDir);
    symlinkSync(hostSecretPath, join(claudeDataDir, '.credentials.json'));

    const securityCalls: string[][] = [];
    expect(() => provisionClaudeCredentialSourceForColdSpawn({
      willReattachPersistent: false,
      sourceDir,
      sourceFiles: { '.credentials.json': VALID_CRED },
      state: { sourceIdentity: 'null', hasPrimaryApiKey: false, verifyStateDir: () => {}, commit: () => {} },
      claudeDataDir,
      provisionLock: join(botDir, 'locks', 'bot.provision'),
      sandboxRequested: false,
      larkAppId: 'cli_test',
      log: () => {},
      keychain: {
        platform: 'darwin',
        run: (args) => {
          securityCalls.push(args);
          return { status: 44 };
        },
      },
    })).toThrow(/unreadable/);

    expect(securityCalls).toEqual([]);
    expect(lstatSync(join(claudeDataDir, '.credentials.json')).isSymbolicLink()).toBe(true);
    expect(readFileSync(hostSecretPath, 'utf-8')).toBe(hostSecret);
  });

  it('refuses cold spawn when claudeDataDir itself is a symlink before touching keychain', () => {
    const sourceDir = makeTempDir();
    const hostDir = makeTempDir();
    writeFileSync(join(hostDir, '.credentials.json'), JSON.stringify({ mcpOAuth: { host: 'secret' } }));

    const botDir = makeTempDir();
    const linkedClaudeDir = join(botDir, 'claude');
    symlinkSync(hostDir, linkedClaudeDir);

    const securityCalls: string[][] = [];
    expect(() => provisionClaudeCredentialSourceForColdSpawn({
      willReattachPersistent: false,
      sourceDir,
      sourceFiles: { '.credentials.json': VALID_CRED },
      state: { sourceIdentity: 'null', hasPrimaryApiKey: false, verifyStateDir: () => {}, commit: () => {} },
      claudeDataDir: linkedClaudeDir,
      provisionLock: join(botDir, 'locks', 'bot.provision'),
      sandboxRequested: false,
      larkAppId: 'cli_test',
      log: () => {},
      keychain: {
        platform: 'darwin',
        run: (args) => {
          securityCalls.push(args);
          return { status: 44 };
        },
      },
    })).toThrow(/not a real directory/);

    expect(securityCalls).toEqual([]);
  });

  it('does not publish credentials when the state directory is swapped before cold provision', () => {
    const sourceDir = makeTempDir();
    mkdirSync(join(sourceDir, 'claude'));
    writeFileSync(join(sourceDir, 'claude', '.credentials.json'), VALID_CRED);
    writeFileSync(join(sourceDir, 'claude', '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'b@b' } }));

    const botRoot = makeTempDir();
    const claudeDir = join(botRoot, 'claude');
    mkdirSync(claudeDir);
    const statePath = join(claudeDir, '.claude.json');
    writeFileSync(statePath, JSON.stringify({ projects: { '/safe': {} } }));

    const state = planClaudeAccountStateReconciliation(statePath, sourceDir);

    // Replace the state/credential directory with a different real directory
    // after preflight planning but before the full cold provision.
    const replacementDir = join(botRoot, 'claude-replacement');
    mkdirSync(replacementDir);
    renameSync(claudeDir, join(botRoot, 'claude-original'));
    renameSync(replacementDir, claudeDir);

    const securityCalls: string[][] = [];
    expect(() => provisionClaudeCredentialSourceForColdSpawn({
      willReattachPersistent: false,
      sourceDir,
      sourceFiles: { '.credentials.json': VALID_CRED },
      state,
      claudeDataDir: claudeDir,
      provisionLock: join(botRoot, 'locks', 'bot.provision'),
      sandboxRequested: false,
      larkAppId: 'cli_test',
      log: () => {},
      keychain: {
        platform: 'darwin',
        run: (args) => { securityCalls.push(args); return { status: 44 }; },
      },
    })).toThrow(/changed during reconciliation/);

    // The identity check runs before keychain purge and credential writes.
    expect(securityCalls).toEqual([]);
    expect(readdirSync(claudeDir)).toEqual([]);
    expect(existsSync(join(claudeDir, '.credentials.json'))).toBe(false);
  });

  it('refuses the credential write when the dir is swapped during keychain purge', () => {
    const sourceDir = makeTempDir();
    mkdirSync(join(sourceDir, 'claude'));
    writeFileSync(join(sourceDir, 'claude', '.credentials.json'), VALID_CRED);
    writeFileSync(join(sourceDir, 'claude', '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'b@b' } }));

    const botRoot = makeTempDir();
    const claudeDir = join(botRoot, 'claude');
    mkdirSync(claudeDir);
    writeFileSync(join(claudeDir, '.credentials.json'), VALID_CRED);
    const statePath = join(claudeDir, '.claude.json');
    writeFileSync(statePath, JSON.stringify({ projects: { '/safe': {} } }));
    const state = planClaudeAccountStateReconciliation(statePath, sourceDir);

    const replacementDir = join(botRoot, 'claude-replacement');
    mkdirSync(replacementDir);
    let swappedDuringDelete = false;

    expect(() => provisionClaudeCredentialSourceForColdSpawn({
      willReattachPersistent: false,
      sourceDir,
      sourceFiles: { '.credentials.json': VALID_CRED },
      state,
      claudeDataDir: claudeDir,
      provisionLock: join(botRoot, 'locks', 'bot.provision'),
      sandboxRequested: false,
      larkAppId: 'cli_test',
      log: () => {},
      keychain: {
        platform: 'darwin',
        run: (args) => {
          // Preflight entry check passes; swap the directory while the purge
          // is running (on the first mutating delete).
          if (args[0] === 'delete-generic-password' && !swappedDuringDelete) {
            swappedDuringDelete = true;
            renameSync(claudeDir, join(botRoot, 'claude-original'));
            renameSync(replacementDir, claudeDir);
            return { status: 44 };
          }
          if (args[0] === 'find-generic-password') return { status: 0, stdout: JSON.stringify({ mcpOAuth: {} }) };
          return { status: 44 };
        },
      },
    })).toThrow(/changed since preflight/);

    expect(swappedDuringDelete).toBe(true);
    // The atomic write must not re-baseline onto the replacement directory.
    expect(readdirSync(claudeDir)).toEqual([]);
    expect(existsSync(join(claudeDir, '.credentials.json'))).toBe(false);
  });
});

describe('stamp path confinement, symlink defense, and path control-character rejection', () => {
  it.each(['', '.', '..', '../../victim', '../escape', 'a/b', 'a\\b', 's1\0evil'])(
    'rejects invalid sessionId %j across stamp path, read, write, and clear',
    (badId) => {
      const root = makeTempDir();
      const dataDir = join(root, 'nested', 'data');
      mkdirSync(dataDir, { recursive: true });
      const victim = join(root, 'victim.json');
      writeFileSync(victim, JSON.stringify({ sourceDir: '/acc/victim' }));

      expect(() => credentialSourceStampPath(dataDir, badId)).toThrow(/invalid sessionId/);
      expect(() => readCredentialSourceStamp(dataDir, badId)).toThrow(/invalid sessionId/);
      expect(() => writeCredentialSourceStamp(dataDir, badId, '/acc/b')).toThrow(/invalid sessionId/);
      expect(() => writeCredentialSourceStamp(dataDir, badId, undefined)).toThrow(/invalid sessionId/);

      expect(readFileSync(victim, 'utf-8')).toBe(JSON.stringify({ sourceDir: '/acc/victim' }));
    },
  );

  it('treats a symlinked stamp file or symlinked stamp directory as unreadable and refuses deleting through a symlinked directory', () => {
    const external = makeTempDir();
    const externalStamp = join(external, 's1.json');
    writeFileSync(externalStamp, JSON.stringify({ sourceDir: '/acc/external' }));

    // Symlinked leaf stamp file -> unreadable (never matches '/acc/external' or null).
    const dataDir1 = makeTempDir();
    mkdirSync(join(dataDir1, 'credentials-source'), { recursive: true });
    symlinkSync(externalStamp, join(dataDir1, 'credentials-source', 's1.json'));
    const stamp1 = readCredentialSourceStamp(dataDir1, 's1');
    expect(stamp1).not.toBeNull();
    expect(stamp1).not.toBe('/acc/external');

    // Symlinked credentials-source directory -> unreadable on read, throws on clear & write without touching external.
    const dataDir2 = makeTempDir();
    symlinkSync(external, join(dataDir2, 'credentials-source'));
    const stamp2 = readCredentialSourceStamp(dataDir2, 's1');
    expect(stamp2).not.toBeNull();
    expect(stamp2).not.toBe('/acc/external');

    expect(() => writeCredentialSourceStamp(dataDir2, 's1', undefined)).toThrow(/not a real directory/);
    expect(() => writeCredentialSourceStamp(dataDir2, 's1', '/acc/b')).toThrow(/not a real directory/);
    expect(existsSync(externalStamp)).toBe(true);
    expect(readFileSync(externalStamp, 'utf-8')).toBe(JSON.stringify({ sourceDir: '/acc/external' }));
  });

  it('treats an oversized stamp file (> 64 KiB) as unreadable', () => {
    const dataDir = makeTempDir();
    const stampDir = join(dataDir, 'credentials-source');
    mkdirSync(stampDir, { recursive: true });
    const stampPath = join(stampDir, 'huge.json');
    writeFileSync(stampPath, '');
    truncateSync(stampPath, 64 * 1024 + 1);

    const stamp = readCredentialSourceStamp(dataDir, 'huge');
    expect(stamp).not.toBeNull();
    expect(stamp).toContain('\u0000');
  });

  it('rejects NUL and newline control characters in normalizeCredentialsSourceDir', () => {
    for (const bad of ['\u0000unreadable', '/acc/b\0', '/acc/b\n', '/acc/\rb', '\n', '\r\n']) {
      expect(() => normalizeCredentialsSourceDir(bad)).toThrow(/NUL or newline/);
    }
    expect(() => normalizeCredentialsSourceDir('~/acct', '/home/user\ninjected')).toThrow(/NUL or newline/);
    expect(() => writeCredentialSourceStamp(makeTempDir(), 's1', '/acc/b\n')).toThrow(/NUL or newline/);
  });
});

describe('prototype tampering defense and strict OAuth/env checks', () => {
  it('strips __proto__, constructor, and prototype in nonAccountClaudeCredentialKeys without mutating prototypes', () => {
    const raw = '{"__proto__":{"pwn":1},"constructor":{"x":2},"prototype":{"y":3},"claudeAiOauth":{"accessToken":"t"},"mcpOAuth":{"a":1}}';
    const keys = nonAccountClaudeCredentialKeys(raw);

    expect(Object.getPrototypeOf(keys)).toBe(Object.prototype);
    expect((keys as Record<string, unknown>).pwn).toBeUndefined();
    expect(Object.hasOwn(keys, '__proto__')).toBe(false);
    expect(Object.hasOwn(keys, 'constructor')).toBe(false);
    expect(Object.hasOwn(keys, 'prototype')).toBe(false);
    expect(Object.hasOwn(keys, 'claudeAiOauth')).toBe(false);
    expect(keys).toEqual({ mcpOAuth: { a: 1 } });
    expect(({} as Record<string, unknown>).pwn).toBeUndefined();
  });

  it('filters dangerous keys and claudeAiOauth in mergePreservedClaudeCredentialKeys and rejects non-object JSON', () => {
    const hostilePreserved = JSON.parse(
      '{"__proto__":{"pwn":1},"constructor":{"x":1},"prototype":{"y":1},"claudeAiOauth":{"accessToken":"evil"},"mcpOAuth":{"srv":1}}',
    ) as Record<string, unknown>;

    const mergedRaw = mergePreservedClaudeCredentialKeys(VALID_CRED, hostilePreserved);
    const merged = JSON.parse(mergedRaw) as Record<string, unknown>;

    expect(Object.getPrototypeOf(merged)).toBe(Object.prototype);
    expect(merged.pwn).toBeUndefined();
    expect(Object.hasOwn(merged, '__proto__')).toBe(false);
    expect(Object.hasOwn(merged, 'constructor')).toBe(false);
    expect(Object.hasOwn(merged, 'prototype')).toBe(false);
    expect(merged).toEqual({
      ...JSON.parse(VALID_CRED),
      mcpOAuth: { srv: 1 },
    });

    expect(() => mergePreservedClaudeCredentialKeys('[]', { mcpOAuth: { srv: 1 } })).toThrow(/must be an object/);
  });

  it('rejects whitespace-only accessToken and non-object credential payloads', () => {
    for (const payload of [
      '[]',
      '"string"',
      JSON.stringify({ claudeAiOauth: [] }),
      JSON.stringify({ claudeAiOauth: { accessToken: '   \t  ' } }),
    ]) {
      const sourceDir = makeTempDir();
      mkdirSync(join(sourceDir, 'claude'));
      writeFileSync(join(sourceDir, 'claude', '.credentials.json'), payload);
      expect(() => readCredentialSource(sourceDir, 'claude')).toThrow();
    }
  });

  it('ignores inherited prototype properties in claudeAuthOverrideKeys', () => {
    const inheritedEnv = Object.create({ ANTHROPIC_API_KEY: 'from-proto', CLAUDE_SECURESTORAGE_CONFIG_DIR: '' }) as Record<string, unknown>;
    expect(claudeAuthOverrideKeys(inheritedEnv)).toEqual([]);

    inheritedEnv.ANTHROPIC_AUTH_TOKEN = 'own-token';
    expect(claudeAuthOverrideKeys(inheritedEnv)).toEqual(['ANTHROPIC_AUTH_TOKEN']);
  });
});

describe('bounded regular-file I/O and fail-closed settings validation', () => {
  it('rejects oversized sparse settings, credential, and state files without reading them into memory', () => {
    const root = makeTempDir();

    const hugeSettings = join(root, 'settings.json');
    writeFileSync(hugeSettings, '');
    truncateSync(hugeSettings, 2 * 1024 * 1024 + 1);
    expect(claudeSettingsAuthOverrides(hugeSettings)).toEqual(['<unreadable>']);

    const sourceDir = makeTempDir();
    mkdirSync(join(sourceDir, 'claude'));
    const hugeCred = join(sourceDir, 'claude', '.credentials.json');
    writeFileSync(hugeCred, '');
    truncateSync(hugeCred, 2 * 1024 * 1024 + 1);
    expect(() => readCredentialSource(sourceDir, 'claude')).toThrow(/exceeds limit/);

    const hugeStateSource = makeTempDir();
    mkdirSync(join(hugeStateSource, 'claude'));
    const hugeState = join(hugeStateSource, 'claude', '.claude.json');
    writeFileSync(hugeState, '');
    truncateSync(hugeState, 16 * 1024 * 1024 + 1);
    expect(() => planClaudeAccountStateReconciliation(join(root, '.claude.json'), hugeStateSource))
      .toThrow(/exceeds limit/);
  });

  it('rejects FIFO named pipes without blocking in settings and credential reads', () => {
    const root = makeTempDir();
    const fifoSettings = join(root, 'settings-fifo.json');
    if (!makeFifo(fifoSettings)) return;

    expect(claudeSettingsAuthOverrides(fifoSettings)).toEqual(['<unreadable>']);

    const sourceDir = makeTempDir();
    mkdirSync(join(sourceDir, 'claude'));
    const fifoCred = join(sourceDir, 'claude', '.credentials.json');
    expect(makeFifo(fifoCred)).toBe(true);
    expect(() => readCredentialSource(sourceDir, 'claude')).toThrow(/not a regular file/);
  });

  it('caps a stream that grows after fstat (Linux /proc regular file reports size 0)', () => {
    // /proc virtual regular files report st.size === 0 yet stream unbounded
    // content, exercising the incremental byte cap that the fstat size check
    // alone cannot cover. Other platforms skip; the branch is platform-neutral.
    if (process.platform !== 'linux') return;
    expect(() => readBoundedRegularFile('/proc/self/status', { noFollow: true, maxBytes: 64 }))
      .toThrow(/exceeds limit/);
  });

  it('fails closed on malformed settings.env and settings.apiKeyHelper types while preserving valid symlinked settings', () => {
    const root = makeTempDir();
    const settingsPath = join(root, 'settings.json');

    for (const malformed of [
      { env: ['ANTHROPIC_API_KEY'] },
      { env: 'ANTHROPIC_API_KEY=1' },
      { env: 42 },
      { apiKeyHelper: { cmd: '/bin/key' } },
      { apiKeyHelper: true },
      { apiKeyHelper: 123 },
    ]) {
      writeFileSync(settingsPath, JSON.stringify(malformed));
      expect(claudeSettingsAuthOverrides(settingsPath)).toEqual(['<unreadable>']);
    }

    writeFileSync(settingsPath, JSON.stringify({ apiKeyHelper: null, env: null }));
    expect(claudeSettingsAuthOverrides(settingsPath)).toEqual([]);

    // Valid symlinked managed settings remains readable.
    const realManaged = join(root, 'managed-real.json');
    writeFileSync(realManaged, JSON.stringify({ env: { ANTHROPIC_API_KEY: 'enterprise-key' } }));
    const managedLink = join(root, 'managed-link.json');
    symlinkSync(realManaged, managedLink);
    expect(claudeSettingsAuthOverrides(managedLink)).toEqual(['ANTHROPIC_API_KEY']);
  });
});

describe('keychain purge boundaries: account validation, iteration cap, budget, and redaction', () => {
  const DIR = '/Users/u/.botmux/bots/cli_hardening/claude';
  const SERVICE = claudeKeychainServiceName(DIR);
  const ITEM = JSON.stringify({
    claudeAiOauth: { accessToken: 'old', refreshToken: 'rotated' },
    mcpOAuth: { srv: { token: 1 } },
  });

  it.each(['-g', '--delete', '-a', 'alice\nbob', 'alice\rbob', 'alice\0bob'])(
    'rejects hostile keychain account %j without invoking security',
    (badAccount) => {
      const calls: string[][] = [];
      const res = purgeClaudeKeychainCredential(DIR, {
        platform: 'darwin',
        account: badAccount,
        run: (args) => {
          calls.push(args);
          return { status: 0 };
        },
      });
      expect(res).toEqual({
        kind: 'failed',
        service: SERVICE,
        detail: 'invalid keychain account',
        unreachable: false,
        preserved: {},
      });
      expect(calls).toEqual([]);
    },
  );

  it('rejects hostile process.env.USER when account is not explicitly provided', () => {
    const prevUser = process.env.USER;
    process.env.USER = '-flag-from-env';
    try {
      const calls: string[][] = [];
      const res = purgeClaudeKeychainCredential(DIR, {
        platform: 'darwin',
        run: (args) => {
          calls.push(args);
          return { status: 0 };
        },
      });
      expect(res).toEqual({
        kind: 'failed',
        service: SERVICE,
        detail: 'invalid keychain account',
        unreachable: false,
        preserved: {},
      });
      expect(calls).toEqual([]);
    } finally {
      if (prevUser === undefined) delete process.env.USER;
      else process.env.USER = prevUser;
    }
  });

  it('stops before fallback find-generic-password when the first lookup exhausts the budget', () => {
    let t = 0;
    const calls: string[][] = [];
    const res = purgeClaudeKeychainCredential(DIR, {
      platform: 'darwin',
      account: 'alice',
      now: () => t,
      run: (args) => {
        calls.push(args);
        t += 3_500;
        return { status: 44 };
      },
    });
    expect(calls).toHaveLength(1);
    expect(res).toMatchObject({ kind: 'failed', service: SERVICE, unreachable: false, preserved: {} });
  });

  it('bounds the deletion loop at the cap and confirms with a read-only find', () => {
    let deleteCount = 0;
    let findCount = 0;
    const res = purgeClaudeKeychainCredential(DIR, {
      platform: 'darwin',
      account: 'alice',
      now: () => 0,
      run: (args) => {
        if (args[0] === 'find-generic-password') {
          findCount++;
          // First find is the preflight read; the post-cap find still finds items.
          return { status: findCount === 1 ? 0 : 0, stdout: ITEM };
        }
        deleteCount++;
        return { status: 0 }; // more duplicates remain
      },
    });
    // Exactly 64 mutating deletes; the cap confirmation must be a non-mutating find.
    expect(deleteCount).toBe(64);
    expect(findCount).toBe(2);
    expect(res).toMatchObject({
      kind: 'failed',
      service: SERVICE,
      unreachable: false,
      preserved: { mcpOAuth: { srv: { token: 1 } } },
    });
    if (res.kind === 'failed') expect(res.detail).toMatch(/exceeded maximum deletion limit \(64\)/);
  });

  it('reports deleted when exactly the cap number of keychain items were removed', () => {
    let deleteCount = 0;
    let findCount = 0;
    const res = purgeClaudeKeychainCredential(DIR, {
      platform: 'darwin',
      account: 'alice',
      now: () => 0,
      run: (args) => {
        if (args[0] === 'find-generic-password') {
          findCount++;
          // Preflight read finds the item; post-cap absence check finds none.
          return findCount === 1 ? { status: 0, stdout: ITEM } : { status: 44 };
        }
        deleteCount++;
        return { status: 0 }; // exactly 64 items, all deleted
      },
    });
    // No 65th delete is issued: confirmation is read-only.
    expect(deleteCount).toBe(64);
    expect(findCount).toBe(2);
    expect(res).toEqual({
      kind: 'deleted',
      service: SERVICE,
      count: 64,
      preserved: { mcpOAuth: { srv: { token: 1 } } },
    });
  });

  it('redacts tokens and truncates oversized error details while preserving ordinary error text', () => {
    const leakedStderr = [
      'keychain failure:',
      'sk-ant-api03-SUPER_SECRET_KEY_12345',
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secretpayload.sig',
      '{"accessToken":"tok-secret-1","refreshToken":"rt-secret-2","primaryApiKey":"pk-secret-3","apiKey":"ak-secret-4"}',
      'x'.repeat(1000),
    ].join(' ');

    const res = purgeClaudeKeychainCredential(DIR, {
      platform: 'darwin',
      account: 'alice',
      run: (args) => {
        if (args[0] === 'find-generic-password') return { status: 1, stderr: leakedStderr };
        return { status: 44 };
      },
    });
    expect(res.kind).toBe('failed');
    if (res.kind === 'failed') {
      expect(res.detail.length).toBeLessThanOrEqual(512);
      expect(res.detail).not.toContain('SUPER_SECRET_KEY_12345');
      expect(res.detail).not.toContain('secretpayload');
      expect(res.detail).not.toContain('tok-secret-1');
      expect(res.detail).not.toContain('rt-secret-2');
      expect(res.detail).not.toContain('pk-secret-3');
      expect(res.detail).not.toContain('ak-secret-4');
      expect(res.detail).toContain('sk-ant-[REDACTED]');
      expect(res.detail).toContain('Bearer [REDACTED]');
    }

    const ordinary = purgeClaudeKeychainCredential(DIR, {
      platform: 'darwin',
      account: 'alice',
      run: () => ({ status: 36, stderr: 'User interaction is not allowed.\n' }),
    });
    expect(ordinary).toEqual({
      kind: 'failed',
      service: SERVICE,
      detail: 'exit 36: User interaction is not allowed.',
      unreachable: true,
      preserved: {},
    });
  });
});

describe('atomic write mode hardening and cold-provision filename validation', () => {
  it.each(['../escaped.json', 'nested/.credentials.json', 'unexpected.json', '.', '..', '.credentials.json\0'])(
    'rejects hostile sourceFiles key %j before touching keychain or filesystem',
    (badKey) => {
      const root = makeTempDir();
      const claudeDataDir = join(root, 'claude');
      mkdirSync(claudeDataDir);
      const sourceDir = makeTempDir();
      const securityCalls: string[][] = [];

      expect(() => provisionClaudeCredentialSourceForColdSpawn({
        willReattachPersistent: false,
        sourceDir,
        sourceFiles: { [badKey]: VALID_CRED },
        state: { sourceIdentity: 'null', hasPrimaryApiKey: false, verifyStateDir: () => {}, commit: () => {} },
        claudeDataDir,
        provisionLock: join(root, 'locks', 'bot.provision'),
        sandboxRequested: false,
        larkAppId: 'cli_test',
        log: () => {},
        keychain: {
          platform: 'darwin',
          run: (args) => {
            securityCalls.push(args);
            return { status: 44 };
          },
        },
      })).toThrow();

      expect(securityCalls).toEqual([]);
      expect(existsSync(join(root, 'escaped.json'))).toBe(false);
      expect(readdirSync(claudeDataDir)).toEqual([]);
    },
  );

  it('writeFileAtomic0600 enforces exact 0600 mode regardless of restrictive umask and preserves original error on rename failure', () => {
    const root = makeTempDir();
    const dst = join(root, '.credentials.json');
    const prevUmask = process.umask(0o200);
    try {
      writeFileAtomic0600(dst, 'secret');
    } finally {
      process.umask(prevUmask);
    }
    expect(lstatSync(dst).mode & 0o777).toBe(0o600);
    expect(readFileSync(dst, 'utf-8')).toBe('secret');

    // Rename failure against non-empty directory must surface the original error and clean up the temp file.
    const occupiedDir = join(root, 'occupied-target');
    mkdirSync(join(occupiedDir, 'child'), { recursive: true });
    let caught: NodeJS.ErrnoException | undefined;
    try {
      writeFileAtomic0600(occupiedDir, 'secret');
    } catch (e) {
      caught = e as NodeJS.ErrnoException;
    }
    expect(caught).toBeDefined();
    expect(['ENOTEMPTY', 'EISDIR', 'EEXIST']).toContain(caught?.code);
    expect(readdirSync(root).filter((n) => n.includes('.tmp-'))).toEqual([]);

    // Best-effort cleanup failure (e.g. unwritable parent after open is impossible, so check cleanup leaves no error masking).
    chmodSync(occupiedDir, 0o700);
  });

  it('keeps the success path on a writable but unreadable (0300) parent directory', () => {
    // Root bypasses discretionary access checks, so only exercise this as a
    // non-privileged user (the CI runner). Opening the parent O_RDONLY for the
    // best-effort cleanup fd must not break create/write/rename under wx-only.
    const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
    if (uid === 0) return;
    const root = makeTempDir();
    const parent = join(root, 'claude');
    mkdirSync(parent);
    const dst = join(parent, '.credentials.json');
    chmodSync(parent, 0o300);
    try {
      writeFileAtomic0600(dst, 'ok');
      expect(readFileSync(dst, 'utf-8')).toBe('ok');
      expect(lstatSync(dst).mode & 0o777).toBe(0o600);
    } finally {
      chmodSync(parent, 0o700);
    }
  });

  it('unlinks the known temp path directly when rename fails in a wx-only (0300) dir', () => {
    const root = makeTempDir();
    const parent = join(root, 'claude');
    mkdirSync(parent);
    // Existing non-empty directory target makes rename of the temp file fail.
    const occupied = join(parent, 'target-dir');
    mkdirSync(join(occupied, 'child'), { recursive: true });
    chmodSync(parent, 0o300);
    try {
      let code: string | undefined;
      try {
        writeFileAtomic0600(occupied, 'secret-token');
      } catch (e) {
        code = (e as NodeJS.ErrnoException).code;
      }
      expect(['ENOTEMPTY', 'EISDIR', 'EEXIST']).toContain(code);
      // Restore read permission before readdir assertions (the write itself
      // only needed wx and already cleaned the temp via direct unlink).
      chmodSync(parent, 0o700);
      expect(readdirSync(parent).filter((n) => n.includes('.tmp-'))).toEqual([]);
    } finally {
      chmodSync(parent, 0o700);
    }
  });

  it('refuses publish and removes a temp renamed into the replacement directory', () => {
    const root = makeTempDir();
    const parent = join(root, 'claude');
    mkdirSync(parent);
    const dst = join(parent, '.credentials.json');
    const parentMoved = join(root, 'claude-original');

    let swapped = false;
    expect(() => writeFileAtomic0600(dst, 'secret-token', {
      afterTempClosed: () => {
        const tmpName = readdirSync(parent).find((n) => n.includes('.tmp-'));
        expect(tmpName).toBeTruthy();
        // Move the original directory aside, replace the path with a fresh real
        // directory, then move the temp in and rename it to an arbitrary name.
        renameSync(parent, parentMoved);
        mkdirSync(parent);
        renameSync(join(parentMoved, tmpName!), join(parent, 'renamed-secret'));
        swapped = true;
      },
    })).toThrow(/changed during atomic write/);

    expect(swapped).toBe(true);
    // The credential must not be published into the replacement directory.
    expect(existsSync(dst)).toBe(false);
    expect(readdirSync(parent)).not.toContain('.credentials.json');
    // The secret-bearing temp is removed even after being renamed.
    expect(readdirSync(parent)).toEqual([]);
  });

  it('removes a temp left in the directory inode moved aside by the swap', () => {
    const root = makeTempDir();
    const parent = join(root, 'claude');
    mkdirSync(parent);
    const dst = join(parent, '.credentials.json');
    const parentMoved = join(root, 'claude-original');

    expect(() => writeFileAtomic0600(dst, 'secret-token', {
      afterTempClosed: () => {
        // Do not carry the temp into the replacement directory; rename the
        // whole parent aside and create a fresh directory at the path.
        renameSync(parent, parentMoved);
        mkdirSync(parent);
      },
    })).toThrow(/changed during atomic write/);

    expect(existsSync(dst)).toBe(false);
    expect(readdirSync(parent)).toEqual([]);
    // The held directory fd cleanup reaches the temp in the moved-aside dir.
    expect(readdirSync(parentMoved)).toEqual([]);
  });

  it('removes a temp renamed within the same parent after the publish rename fails', () => {
    const root = makeTempDir();
    const parent = join(root, 'claude');
    mkdirSync(parent);
    const dst = join(parent, '.credentials.json');

    let code: string | undefined;
    try {
      writeFileAtomic0600(dst, 'secret-token', {
        afterTempClosed: () => {
          // Rename the temp inside the unchanged parent; the later publish
          // rename then fails ENOENT on the original temp path.
          const tmpName = readdirSync(parent).find((n) => n.includes('.tmp-'));
          renameSync(join(parent, tmpName!), join(parent, 'renamed-secret'));
        },
      });
    } catch (e) {
      code = (e as NodeJS.ErrnoException).code;
    }

    expect(code).toBe('ENOENT');
    expect(existsSync(dst)).toBe(false);
    // Inode scan removes the renamed temp; nothing secret remains.
    expect(readdirSync(parent)).toEqual([]);
  });

  it('does not unlink a foreign file when the swapped parent holds a replaced temp inode', () => {
    const root = makeTempDir();
    const parent = join(root, 'claude');
    mkdirSync(parent);
    const dst = join(parent, '.credentials.json');
    const parentMoved = join(root, 'claude-original');
    const foreignTarget = join(root, 'foreign-target');
    writeFileSync(foreignTarget, 'keep');

    expect(() => writeFileAtomic0600(dst, 'secret', {
      afterTempClosed: () => {
        const tmpName = readdirSync(parent).find((n) => n.includes('.tmp-'));
        renameSync(parent, parentMoved);
        mkdirSync(parent);
        symlinkSync(foreignTarget, join(parent, tmpName!));
      },
    })).toThrow(/changed during atomic write/);

    // Cleanup must not unlink through the swapped symlink: the target survives.
    expect(existsSync(foreignTarget)).toBe(true);
    expect(readFileSync(foreignTarget, 'utf-8')).toBe('keep');
  });

  it('fails closed (ELOOP) when the parent becomes a symlink before the fd open', () => {
    const root = makeTempDir();
    const parent = join(root, 'claude');
    mkdirSync(parent);
    const dst = join(parent, '.credentials.json');
    const external = join(root, 'external');
    mkdirSync(external);

    let swapped = false;
    let code: string | undefined;
    try {
      writeFileAtomic0600(dst, 'secret-token', {
        beforeParentOpen: () => {
          // Swap the real directory for a symlink after identity validation.
          rmSync(parent, { recursive: true, force: true });
          symlinkSync(external, parent);
          swapped = true;
        },
      });
    } catch (e) {
      code = (e as NodeJS.ErrnoException).code;
    }

    expect(swapped).toBe(true);
    // The symlink/open failure must be rethrown, not swallowed as an EACCES-style
    // permission fallback; no temp file may be created through the symlink.
    expect(['ELOOP', 'ENOTDIR']).toContain(code);
    expect(readdirSync(external)).toEqual([]);
    expect(existsSync(join(external, '.credentials.json'))).toBe(false);
  });
});
