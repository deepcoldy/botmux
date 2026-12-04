import {
  chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync,
  statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readDingtalkSecret } from '../src/im/dingtalk/config/config.js';
import {
  commitDingtalkConfiguration, createDingtalkConfigurationStore,
  DingtalkConfigurationConflictError, readDingtalkConfiguration,
} from '../src/im/dingtalk/config/store.js';
import { atomicWriteFileSync } from '../src/utils/atomic-write.js';
import { withFileLock } from '../src/utils/file-lock.js';
import { deferred, dingtalkTemp, testDingtalkConfig } from './helpers/dingtalk.js';

describe('DingTalk private configuration transactions', () => {
  let temp: ReturnType<typeof dingtalkTemp>;
  let file: string;
  beforeEach(() => {
    temp = dingtalkTemp();
    // A host's TMPDIR can itself traverse a user-created symlink. Fixtures use
    // the actual private directory; symlink policy is exercised separately.
    temp.directory = realpathSync(temp.directory);
    file = join(temp.directory, 'config.json');
  });
  afterEach(() => temp.cleanup());
  const value = () => ({
    ...testDingtalkConfig(),
    managedCore: {
      botId: 'local_dingtalk_test', cli: 'claude', backend: 'pty' as const,
      workingDirectory: temp.directory, stateDir: join(temp.directory, 'core'), port: 19001,
    },
  });

  it('creates a private config with only a credential reference and reads its exact snapshot', async () => {
    file = join(temp.directory, 'new', 'connection', 'config.json');
    const config = await commitDingtalkConfiguration({ file, expectedRaw: undefined, value: value(), secret: 'private-secret-one' });
    const snapshot = readDingtalkConfiguration(file);
    expect(snapshot.config).toEqual(config);
    expect(snapshot.raw).toBe(readFileSync(file, 'utf8'));
    expect(snapshot.raw).not.toContain('private-secret-one');
    expect(config.secretEnv).toBeUndefined();
    expect(config.secretFile).not.toBe(file);
    expect(readDingtalkSecret(config)).toBe('private-secret-one');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(config.secretFile!).mode & 0o777).toBe(0o600);
    for (const directory of [dirname(file), dirname(dirname(file)), dirname(config.secretFile!)]) {
      expect(statSync(directory).mode & 0o777).toBe(0o700);
    }
  });

  it('allows environment references without reading or copying their values', async () => {
    const config = await commitDingtalkConfiguration({ file, expectedRaw: undefined, value: value() });
    expect(config.secretEnv).toBe('DINGTALK_TEST_SECRET');
    expect(config.secretFile).toBeUndefined();
    expect(readdirSync(temp.directory)).toEqual(['config.json']);
  });

  it('validates the actual POSIX directory even when its name contains a backslash', async () => {
    if (process.platform === 'win32') return;
    const directory = join(temp.directory, 'literal\\component');
    file = join(directory, 'config.json');
    await commitDingtalkConfiguration({ file, expectedRaw: undefined, value: value() });
    expect(existsSync(join(temp.directory, 'literal'))).toBe(false);
    const before = readDingtalkConfiguration(file);
    // A similarly spelled private path must not bless this public directory.
    mkdirSync(join(temp.directory, 'literal', 'component'), { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o755);
    await expect(commitDingtalkConfiguration({ file, expectedRaw: before.raw, value: before.config, secret: 'never-written' }))
      .rejects.toThrow();
    expect(readFileSync(file, 'utf8')).toBe(before.raw);
    expect(existsSync(join(directory, 'secrets'))).toBe(false);
  });

  it('uses a fresh immutable generation on every rotation, even for the same credential', async () => {
    const first = await commitDingtalkConfiguration({ file, expectedRaw: undefined, value: value(), secret: 'same-secret' });
    const firstInode = statSync(first.secretFile!).ino;
    const second = await commitDingtalkConfiguration({
      file, expectedRaw: readDingtalkConfiguration(file).raw, value: first, secret: 'same-secret',
    });
    expect(second.secretFile).not.toBe(first.secretFile);
    expect(statSync(first.secretFile!).ino).toBe(firstInode);
    expect(readDingtalkSecret(first)).toBe('same-secret');
    expect(readDingtalkSecret(second)).toBe('same-secret');
    const third = await commitDingtalkConfiguration({
      file, expectedRaw: readDingtalkConfiguration(file).raw, value: { ...second, displayName: 'renamed' },
    });
    expect(third.secretFile).toBe(second.secretFile);
    expect(readdirSync(dirname(first.secretFile!))).toHaveLength(2);
  });

  it('supplies the sole reference for an otherwise credential-less draft', async () => {
    const { secretEnv: _env, ...draft } = value();
    const config = await commitDingtalkConfiguration({ file, expectedRaw: undefined, value: draft, secret: 'draft-secret' });
    expect(readDingtalkSecret(config)).toBe('draft-secret');
  });

  it('treats undefined as create-only and never generates credentials for a stale snapshot', async () => {
    await commitDingtalkConfiguration({ file, expectedRaw: undefined, value: value() });
    const raw = readDingtalkConfiguration(file).raw;
    for (const expectedRaw of [undefined, '', `${raw} `]) {
      await expect(commitDingtalkConfiguration({ file, expectedRaw, value: value(), secret: 'unused-secret' }))
        .rejects.toBeInstanceOf(DingtalkConfigurationConflictError);
      expect(readFileSync(file, 'utf8')).toBe(raw);
      expect(existsSync(join(temp.directory, 'secrets'))).toBe(false);
    }
  });

  it('rejects an update if the file disappeared rather than recreating lost state', async () => {
    await expect(commitDingtalkConfiguration({ file, expectedRaw: '{}', value: value() }))
      .rejects.toBeInstanceOf(DingtalkConfigurationConflictError);
    expect(existsSync(file)).toBe(false);
  });

  it('serializes concurrent creators with exactly one successful generation', async () => {
    const results = await Promise.allSettled(['first', 'second'].map(displayName => commitDingtalkConfiguration({
      file, expectedRaw: undefined, value: { ...value(), displayName }, secret: `${displayName}-secret`,
    })));
    const winner = results.find(result => result.status === 'fulfilled')!;
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
    if (winner.status !== 'fulfilled') throw new Error('missing winner');
    expect(readDingtalkConfiguration(file).config).toEqual(winner.value);
    expect(readdirSync(join(temp.directory, 'secrets'))).toHaveLength(1);
  });

  it('prevents lost updates and lets a losing editor retry against the winning snapshot', async () => {
    await commitDingtalkConfiguration({ file, expectedRaw: undefined, value: value() });
    const initial = readDingtalkConfiguration(file);
    const edits = [{ displayName: 'new-name' }, { allowedUsers: ['alice', 'bob', 'carol'] }];
    const results = await Promise.allSettled(edits.map(edit => commitDingtalkConfiguration({
      file, expectedRaw: initial.raw, value: { ...initial.config, ...edit },
    })));
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const loser = results.findIndex(result => result.status === 'rejected');
    const latest = readDingtalkConfiguration(file);
    await commitDingtalkConfiguration({ file, expectedRaw: latest.raw, value: { ...latest.config, ...edits[loser] } });
    expect(readDingtalkConfiguration(file).config).toMatchObject({
      displayName: 'new-name', allowedUsers: ['alice', 'bob', 'carol'],
    });
  });

  it('takes the snapshot after acquiring the real lock, including an intervening manual edit', async () => {
    await commitDingtalkConfiguration({ file, expectedRaw: undefined, value: value() });
    const before = readDingtalkConfiguration(file);
    const entered = deferred<void>();
    const release = deferred<void>();
    const holder = withFileLock(file, async () => { entered.resolve(); await release.promise; });
    await entered.promise;
    const pending = commitDingtalkConfiguration({ file, expectedRaw: before.raw, value: before.config, secret: 'stale-secret' });
    const intervening = JSON.stringify({ ...before.config, displayName: 'operator edit' });
    try {
      atomicWriteFileSync(file, intervening, { mode: 0o600, durable: true, followTargetSymlink: false });
    } finally { release.resolve(); }
    await holder;
    await expect(pending).rejects.toBeInstanceOf(DingtalkConfigurationConflictError);
    expect(readDingtalkConfiguration(file).raw).toBe(intervening);
    expect(existsSync(join(temp.directory, 'secrets'))).toBe(false);
  });

  it('retains the old credential and config when publication fails before rename, without leaking errors', async () => {
    const old = await commitDingtalkConfiguration({ file, expectedRaw: undefined, value: value(), secret: 'old-private-secret' });
    const before = readDingtalkConfiguration(file);
    let generated: string | undefined;
    let observed: { secret: string; mode: number; previous: string } | undefined;
    const store = createDingtalkConfigurationStore({
      writeConfiguration: (_path, text) => {
        generated = JSON.parse(text).secretFile;
        observed = {
          secret: readFileSync(generated!, 'utf8'),
          mode: statSync(generated!).mode & 0o777,
          previous: readFileSync(file, 'utf8'),
        };
        throw new Error('unsafe underlying error: new-private-secret');
      },
    });
    await expect(store.commitDingtalkConfiguration({
      file, expectedRaw: before.raw, value: old, secret: 'new-private-secret',
    })).rejects.toThrow(/^dingtalk_configuration_write_failed$/);
    expect(readDingtalkConfiguration(file)).toEqual(before);
    expect(readDingtalkSecret(old)).toBe('old-private-secret');
    expect(generated).not.toBe(old.secretFile);
    expect(observed).toEqual({ secret: 'new-private-secret', mode: 0o600, previous: before.raw });
  });

  it('preserves a published generation on an uncertain post-rename failure and rejects a stale retry', async () => {
    const old = await commitDingtalkConfiguration({ file, expectedRaw: undefined, value: value(), secret: 'old-secret' });
    const before = readDingtalkConfiguration(file);
    const store = createDingtalkConfigurationStore({
      writeConfiguration: (path, text) => {
        atomicWriteFileSync(path, text, { mode: 0o600, durable: true, followTargetSymlink: false });
        throw new Error('injected directory fsync failure with secret data');
      },
    });
    await expect(store.commitDingtalkConfiguration({
      file, expectedRaw: before.raw, value: old, secret: 'new-secret',
    })).rejects.toThrow(/^dingtalk_configuration_write_failed$/);
    const published = readDingtalkConfiguration(file);
    expect(published.config.secretFile).not.toBe(old.secretFile);
    expect(readDingtalkSecret(published.config)).toBe('new-secret');
    expect(readDingtalkSecret(old)).toBe('old-secret');
    await expect(commitDingtalkConfiguration({ file, expectedRaw: before.raw, value: old, secret: 'retry-secret' }))
      .rejects.toBeInstanceOf(DingtalkConfigurationConflictError);
    expect(readDingtalkConfiguration(file)).toEqual(published);
    expect(readdirSync(join(temp.directory, 'secrets'))).toHaveLength(2);
  });

  it('refuses plaintext/invalid runtime input and invalid secret bytes before any publication', async () => {
    for (const invalid of [
      { ...value(), clientSecret: 'plaintext-secret' },
      { ...value(), admins: ['not-allowed'] },
      { ...value(), managedCore: { ...value().managedCore, port: 0 } },
      { ...value(), managedCore: undefined },
    ]) {
      await expect(commitDingtalkConfiguration({ file, expectedRaw: undefined, value: invalid }))
        .rejects.toThrow(/^dingtalk_configuration_write_failed$/);
    }
    for (const secret of ['', 'with space', 'with\nnewline', 'with\0nul', 'x'.repeat(8193)]) {
      await expect(commitDingtalkConfiguration({ file, expectedRaw: undefined, value: value(), secret }))
        .rejects.toThrow(/^dingtalk_configuration_write_failed$/);
    }
    expect(readdirSync(temp.directory)).toEqual([]);
  });

  it.each(['existing', 'dangling', 'hardlink', 'directory'])('rejects %s config leaves without modifying their targets', async kind => {
    const target = join(temp.directory, 'target');
    if (kind === 'directory') mkdirSync(file, { mode: 0o700 });
    else if (kind === 'hardlink') { writeFileSync(target, 'target-text', { mode: 0o600 }); linkSync(target, file); }
    else {
      if (kind === 'existing') writeFileSync(target, 'target-text', { mode: 0o600 });
      symlinkSync(target, file);
    }
    await expect(commitDingtalkConfiguration({ file, expectedRaw: undefined, value: value(), secret: 'secret' })).rejects.toThrow();
    expect(() => readDingtalkConfiguration(file)).toThrow();
    if (kind === 'existing' || kind === 'hardlink') expect(readFileSync(target, 'utf8')).toBe('target-text');
    if (kind === 'existing' || kind === 'dangling') expect(lstatSync(file).isSymbolicLink()).toBe(true);
    expect(existsSync(join(temp.directory, 'secrets'))).toBe(false);
  });

  it.each(['public-directory', 'symlink-directory', 'public-config', 'symlink-secrets'])('rejects unsafe storage: %s', async kind => {
    const target = join(temp.directory, 'target');
    mkdirSync(target, { mode: 0o700 });
    if (kind === 'public-directory') { chmodSync(target, 0o755); file = join(target, 'config.json'); }
    if (kind === 'symlink-directory') {
      symlinkSync(target, join(temp.directory, 'alias'));
      file = join(temp.directory, 'alias', 'config.json');
    }
    if (kind === 'public-config') writeFileSync(file, '{}', { mode: 0o644 });
    if (kind === 'symlink-secrets') symlinkSync(target, join(temp.directory, 'secrets'));
    await expect(commitDingtalkConfiguration({ file, expectedRaw: undefined, value: value(), secret: 'secret' })).rejects.toThrow();
    expect(readdirSync(target)).toEqual([]);
  });

  it('rejects reading and updating a valid configuration whose permissions were widened beyond 0600', async () => {
    await commitDingtalkConfiguration({ file, expectedRaw: undefined, value: value(), secret: 'secret' });
    const valid = readDingtalkConfiguration(file);
    expect(valid.config.clientId).toBe('client-test');
    chmodSync(file, 0o644);
    expect(() => readDingtalkConfiguration(file)).toThrow(/^dingtalk_configuration_unavailable$/);
    await expect(commitDingtalkConfiguration({
      file, expectedRaw: valid.raw, value: { ...valid.config, displayName: 'Updated' },
    })).rejects.toThrow(/^dingtalk_configuration_write_failed$/);
  });

  it('rejects malformed or oversized reads without echoing their contents', () => {
    for (const text of ['private-secret-not-json', JSON.stringify({ clientSecret: 'private-secret' }), 'x'.repeat(1024 * 1024 + 1)]) {
      writeFileSync(file, text, { mode: 0o600 });
      expect(() => readDingtalkConfiguration(file)).toThrow(/^dingtalk_configuration_unavailable$/);
    }
  });
});
