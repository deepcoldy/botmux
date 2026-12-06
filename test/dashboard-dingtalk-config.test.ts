import { createHash } from 'node:crypto';
import {
  chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DingtalkDashboardConfig, DingtalkDashboardError, dingtalkConnectionCount, dingtalkRegistry,
} from '../src/dashboard/dingtalk/config.js';
import { dingtalkConfigId, dingtalkConfigPath } from '../src/im/dingtalk/config/discovery.js';
import { commitDingtalkConfiguration, readDingtalkConfiguration } from '../src/im/dingtalk/config/store.js';
import { dingtalkDesiredStatePath } from '../src/im/dingtalk/config/fleet-desired-state.js';
import { dingtalkRestartSettingsFingerprint } from '../src/im/dingtalk/contract/runtime-config.js';
import { atomicWriteFileSync } from '../src/utils/atomic-write.js';
import { withFileLock } from '../src/utils/file-lock.js';
import { dingtalkRuntimeFixture } from './helpers/dingtalk-runtime-config.js';
import { deferred } from './helpers/dingtalk.js';

describe('DingTalk Dashboard configuration against real private storage', () => {
  let f: Awaited<ReturnType<typeof dingtalkRuntimeFixture>>;
  let api: DingtalkDashboardConfig, id: string;
  beforeEach(async () => {
    f = await dingtalkRuntimeFixture();
    id = dingtalkConfigId(f.file);
    api = new DingtalkDashboardConfig({ root: f.root });
  });
  afterEach(() => f.cleanup());

  it('persists only boolean hot-policy edits with CAS and no restart debt', async () => {
    const before = api.get(id);
    expect(before.hideLocalAddresses).toBe(true);
    for (const value of [null, 0, 'false']) await expect(api.patch(id, { revision: before.revision, hideLocalAddresses: value })).rejects.toMatchObject({status:400});
    const after = await api.patch(id, { revision: before.revision, hideLocalAddresses: false });
    expect(after).toMatchObject({hideLocalAddresses:false,restartFieldsChanged:false});
    expect(api.get(id)).toMatchObject({hideLocalAddresses:false,revision:after.revision});
    await expect(api.patch(id, { revision:before.revision, hideLocalAddresses:true })).rejects.toMatchObject({status:409});
    expect(dingtalkRestartSettingsFingerprint(readDingtalkConfiguration(f.file, f.root).config)).toBe(dingtalkRestartSettingsFingerprint(f.config));
  });

  it('projects credential source and identity hints without leaking env values, config, or secret paths', async () => {
    const envName = f.config.secretEnv!, saved = process.env[envName];
    process.env[envName] = 'environment-credential-must-not-escape';
    try {
      const envView = api.get(id), raw = readFileSync(f.file, 'utf8');
      expect(envView).toMatchObject({
        id, credentialSource: 'env', secretEnvName: envName,
        revision: createHash('sha256').update(raw).digest('hex'),
      });
      for (const value of [process.env[envName]!, f.config.clientId, f.config.corpId, f.config.robotCode, raw]) {
        expect(JSON.stringify(envView)).not.toContain(value);
      }
      for (const field of ['secretFile', 'secretEnv', 'clientSecret', 'raw', 'managedCore']) {
        expect(envView).not.toHaveProperty(field);
      }
      const committed = await commitDingtalkConfiguration({
        file: f.file, root: f.root, expectedRaw: raw, value: f.config, secret: 'file-credential-must-not-escape',
      });
      const fileView = api.get(id);
      expect(fileView.credentialSource).toBe('file');
      expect(fileView).not.toHaveProperty('secretEnvName');
      expect(JSON.stringify(fileView)).not.toContain(committed.secretFile!);
      expect(JSON.stringify(fileView)).not.toContain('file-credential-must-not-escape');
      expect(JSON.stringify(fileView)).not.toContain('environment-credential-must-not-escape');
      const patched = await api.patch(id, { revision: fileView.revision, displayName: 'safe rename' });
      expect(JSON.stringify(patched)).not.toContain(committed.secretFile!);
      expect(JSON.stringify(patched)).not.toContain('file-credential-must-not-escape');
      expect(readDingtalkConfiguration(f.file, f.root).config.secretFile).toBe(committed.secretFile);
    } finally {
      if (saved === undefined) delete process.env[envName]; else process.env[envName] = saved;
    }
  });

  it('keeps configuration readable and patchable when desired state is corrupt', async () => {
    const desired = dingtalkDesiredStatePath(f.root);
    writeFileSync(desired, '{corrupt-desired', { mode: 0o600 });
    expect(dingtalkRegistry(f.root).entries.map(entry => entry.id)).toEqual([id]);
    expect(dingtalkConnectionCount(f.root)).toBe(1);
    const before = api.get(id);
    const result = await api.patch(id, { revision: before.revision, displayName: 'renamed' });
    expect(result.displayName).toBe('renamed');
    expect(result.restartFieldsChanged).toBe(false);
    expect(readFileSync(desired, 'utf8')).toBe('{corrupt-desired');
  });

  it('uses the exact raw revision and rejects even whitespace-only intervening edits', async () => {
    const before = api.get(id), intervening = `\n${readFileSync(f.file, 'utf8')}`;
    writeFileSync(f.file, intervening);
    await expect(api.patch(id, { revision: before.revision, displayName: 'stale editor' })).rejects.toMatchObject({
      status: 409, message: 'dingtalk_configuration_changed',
    });
    expect(readFileSync(f.file, 'utf8')).toBe(intervening);
    expect(api.get(id).revision).toBe(createHash('sha256').update(intervening).digest('hex'));
  });

  it('rejects CAS after waiting for the real file lock and preserves the intervening ACL edit', async () => {
    const observed = deferred<void>(), locked = deferred<void>(), release = deferred<void>();
    let watch = false;
    const reader = new DingtalkDashboardConfig({
      root: f.root,
      read: (file, root) => {
        const snapshot = readDingtalkConfiguration(file, root);
        if (watch) observed.resolve();
        return snapshot;
      },
    });
    const before = reader.get(id);
    const holder = withFileLock(f.file, async () => { locked.resolve(); await release.promise; });
    await locked.promise;
    watch = true;
    const pending = reader.patch(id, { revision: before.revision, displayName: 'browser change' })
      .then(() => undefined, error => error);
    let intervening = '';
    try {
      await observed.promise;
      intervening = JSON.stringify({ ...f.config, allowedUsers: ['alice', 'bob', 'carol'], displayName: 'operator change' });
      atomicWriteFileSync(f.file, intervening, { mode: 0o600, durable: true, followTargetSymlink: false });
    } finally { release.resolve(); }
    await holder;
    expect(await pending).toMatchObject({ status: 409, message: 'dingtalk_configuration_changed' });
    expect(readFileSync(f.file, 'utf8')).toBe(intervening);
    expect(reader.get(id)).toMatchObject({ displayName: 'operator change', allowedUsers: ['alice', 'bob', 'carol'] });
  });

  it('deduplicates allowed users, retains administrators, and accepts the 500-entry boundary', async () => {
    const deduped = await api.patch(id, { revision: api.get(id).revision, allowedUsers: ['alice', 'alice', 'carol'] });
    expect(deduped.allowedUsers).toEqual(['alice', 'carol']);
    expect(deduped.admins).toEqual(['alice']);
    expect(deduped.restartFieldsChanged).toBe(false);
    const users = ['alice', ...Array.from({ length: 499 }, (_, i) => `staff-${i}`)];
    const result = await api.patch(id, { revision: deduped.revision, allowedUsers: users });
    expect(result.allowedUsers).toEqual(users);
    expect(readDingtalkConfiguration(f.file, f.root).config.allowedUsers).toEqual(users);
  });

  it('rejects wildcard, missing admins, whitespace/control IDs, and oversized ACLs without writing', async () => {
    const before = readFileSync(f.file, 'utf8'), revision = api.get(id).revision;
    for (const allowedUsers of [
      [], ['bob'], ['alice', '*'], ['alice', ''], ['alice', 'staff with space'], ['alice', 'staff\n'],
      ['alice', '\0'], ['alice', 42], null, 'alice', Array.from({ length: 501 }, () => 'alice'),
    ]) {
      await expect(api.patch(id, { revision, allowedUsers })).rejects.toMatchObject({
        status: 400, message: 'dingtalk_invalid_configuration',
      });
      expect(readFileSync(f.file, 'utf8')).toBe(before);
    }
  });

  it('rejects nonobjects, prototype-bearing objects, pollution keys, and every forbidden field', async () => {
    const before = readFileSync(f.file, 'utf8'), revision = api.get(id).revision;
    const invalid: unknown[] = [
      null, [], 'text', 1, true, new Date(), Object.create({ revision, displayName: 'inherited' }),
      JSON.parse(`{"revision":"${revision}","__proto__":{"polluted":true}}`),
      { revision, constructor: {} }, { revision, prototype: {} },
      ...['clientSecret', 'secretFile', 'secretEnv', 'clientId', 'corpId', 'robotCode', 'admins',
        'managedCore', 'managedCore.port', 'port', 'stateDir', 'version', 'unknown'].map(key => ({
        revision, [key]: 'not-authorized',
      })),
    ];
    for (const body of invalid) {
      await expect(api.patch(id, body)).rejects.toMatchObject({ status: 400, message: 'dingtalk_invalid_configuration' });
      expect(readFileSync(f.file, 'utf8')).toBe(before);
    }
    expect(Object.prototype).not.toHaveProperty('polluted');
    const body = Object.assign(Object.create(null), { revision, displayName: 'pure null-prototype object' });
    expect((await api.patch(id, body)).displayName).toBe('pure null-prototype object');
  });

  it('validates revision and editable value types without partially applying another valid field', async () => {
    const before = readFileSync(f.file, 'utf8'), revision = api.get(id).revision;
    for (const body of [
      {}, { revision: '' }, { revision: 'x'.repeat(64) }, { revision: null },
      { revision, displayName: '' }, { revision, displayName: ' ' }, { revision, displayName: 'x'.repeat(257) },
      { revision, cli: 'not-an-installed-adapter' }, { revision, backend: 'shell' },
      { revision, model: 123 }, { revision, model: 'x'.repeat(2049) }, { revision, model: 'bad\0model' },
      { revision, displayName: 'otherwise valid', groupSessionMode: 'unexpected' },
    ]) {
      await expect(api.patch(id, body)).rejects.toMatchObject({ status: 400, message: 'dingtalk_invalid_configuration' });
      expect(readFileSync(f.file, 'utf8')).toBe(before);
    }
  });

  it('canonicalizes working directories, trims models, clears whitespace models, and reports restart changes accurately', async () => {
    const alias = join(f.directory, 'workspace-alias');
    symlinkSync(f.directory, alias);
    let result = await api.patch(id, { revision: api.get(id).revision, workingDirectory: `${alias}/./`, model: '   ' });
    expect(result).toMatchObject({ workingDirectory: realpathSync(f.directory), model: '', restartFieldsChanged: false });
    expect(readDingtalkConfiguration(f.file, f.root).config.managedCore).not.toHaveProperty('model');
    const other = join(f.directory, 'another-workspace'); mkdirSync(other);
    result = await api.patch(id, { revision: result.revision, workingDirectory: other, model: '  selected-model  ' });
    expect(result).toMatchObject({ workingDirectory: realpathSync(other), model: 'selected-model', restartFieldsChanged: true });
    expect(readDingtalkConfiguration(f.file, f.root).config.managedCore.model).toBe('selected-model');
    result = await api.patch(id, { revision: result.revision, model: '    ' });
    expect(result).toMatchObject({ model: '', restartFieldsChanged: true });
    expect(readDingtalkConfiguration(f.file, f.root).config.managedCore).not.toHaveProperty('model');
    result = await api.patch(id, { revision: result.revision, model: '' });
    expect(result.restartFieldsChanged).toBe(false);
  });

  it('rejects relative, nonexistent, non-directory, and dangling workspace paths', async () => {
    const regular = join(f.directory, 'regular-file'), dangling = join(f.directory, 'dangling');
    writeFileSync(regular, 'not a directory'); symlinkSync(join(f.directory, 'absent'), dangling);
    const before = readFileSync(f.file, 'utf8'), revision = api.get(id).revision;
    for (const workingDirectory of ['relative', join(f.directory, 'missing'), regular, dangling, '/bad\0path', null]) {
      await expect(api.patch(id, { revision, workingDirectory })).rejects.toMatchObject({
        status: 400, message: 'dingtalk_working_directory_unavailable',
      });
      expect(readFileSync(f.file, 'utf8')).toBe(before);
    }
  });

  it('leaves restart-only edits pending across a later hot-field patch without misreporting that patch', async () => {
    const launched = dingtalkRestartSettingsFingerprint(f.config);
    const before = api.get(id), cli = before.availableClis.find(candidate => candidate !== before.cli);
    expect(cli).toBeDefined();
    let result = await api.patch(id, { revision: before.revision, cli, backend: 'tmux' });
    expect(result.restartFieldsChanged).toBe(true);
    const pending = dingtalkRestartSettingsFingerprint(readDingtalkConfiguration(f.file, f.root).config);
    expect(pending).not.toBe(launched);
    result = await api.patch(id, {
      revision: result.revision, displayName: 'hot edit', groupSessionMode: 'shared', allowedUsers: ['alice', 'carol'],
    });
    expect(result.restartFieldsChanged).toBe(false);
    expect(dingtalkRestartSettingsFingerprint(readDingtalkConfiguration(f.file, f.root).config)).toBe(pending);
  });

  it.each(['before', 'after'] as const)('reports an uncertain %s-publication failure without echoing the underlying error or retrying', async phase => {
    let calls = 0;
    const writer = new DingtalkDashboardConfig({
      root: f.root,
      commit: async input => {
        calls++;
        if (phase === 'after') await commitDingtalkConfiguration(input);
        throw new Error(`sensitive-credential-at-${f.file}`);
      },
    });
    const view = writer.get(id), before = readFileSync(f.file, 'utf8');
    await expect(writer.patch(id, { revision: view.revision, displayName: 'requested' })).rejects.toMatchObject({
      status: 409, message: 'dingtalk_configuration_write_unconfirmed',
    });
    expect(calls).toBe(1);
    if (phase === 'before') expect(readFileSync(f.file, 'utf8')).toBe(before);
    else {
      expect(api.get(id).displayName).toBe('requested');
      expect(api.get(id).revision).not.toBe(view.revision);
    }
  });

  it('never returns raw contents from malformed or unknown configurations', () => {
    for (const unknown of ['../../outside', id.slice(0, 63), 'f'.repeat(64)]) {
      expect(() => api.get(unknown)).toThrow('dingtalk_connection_not_found');
    }
    writeFileSync(f.file, '{plaintext-private-content');
    try { api.get(id); throw new Error('expected rejection'); }
    catch (error) {
      expect(error).toBeInstanceOf(DingtalkDashboardError);
      expect(error).toMatchObject({ status: 409, message: 'dingtalk_configuration_unavailable' });
      expect(String(error)).not.toContain('plaintext-private-content');
      expect(String(error)).not.toContain(f.file);
    }
  });
});

describe('diagnostic registry and nonthrowing board count', () => {
  let f: Awaited<ReturnType<typeof dingtalkRuntimeFixture>>;
  beforeEach(async () => { f = await dingtalkRuntimeFixture(); });
  afterEach(() => f.cleanup());

  it('does not create an absent root and ignores empty pairing folders and unrelated names', () => {
    const absent = join(f.directory, 'absent-root');
    expect(dingtalkConnectionCount(absent)).toBe(0);
    expect(dingtalkRegistry(absent).entries).toEqual([]);
    expect(existsSync(absent)).toBe(false);
    const draft = dirname(dingtalkConfigPath('cancelled-pairing', f.root));
    mkdirSync(draft, { mode: 0o700 });
    mkdirSync(join(f.root, 'connections', 'not-registered'), { mode: 0o700 });
    expect(dingtalkConnectionCount(f.root)).toBe(1);
    expect(dingtalkRegistry(f.root).entries.map(entry => entry.file)).toEqual([f.file]);
    rmSync(f.file);
    expect(dingtalkConnectionCount(f.root)).toBe(0);
    expect(dingtalkRegistry(f.root).entries).toEqual([]);
  });

  it.each(['invalid-json', 'public-file', 'dangling-config', 'config-directory'])('retains a %s configuration as diagnostic evidence', kind => {
    if (kind === 'invalid-json') writeFileSync(f.file, '{broken');
    if (kind === 'public-file') chmodSync(f.file, 0o644);
    if (kind === 'dangling-config') { rmSync(f.file); symlinkSync(join(f.directory, 'absent'), f.file); }
    if (kind === 'config-directory') { rmSync(f.file); mkdirSync(f.file, { mode: 0o700 }); }
    const entries = dingtalkRegistry(f.root).entries;
    expect(entries).toEqual([{ id: dingtalkConfigId(f.file), file: f.file, botRoot: f.botRoot }]);
    expect(dingtalkConnectionCount(f.root)).toBe(1);
    expect(() => new DingtalkDashboardConfig({ root: f.root }).get(entries[0]!.id))
      .toThrow('dingtalk_configuration_unavailable');
  });

  it.each(['public-root', 'file-root', 'root-link', 'dangling-root', 'damaged-connection'])('returns sentinel one rather than throwing for %s', kind => {
    if (kind === 'public-root') chmodSync(f.root, 0o755);
    if (kind === 'file-root') { rmSync(f.root, { recursive: true }); writeFileSync(f.root, 'damaged'); }
    if (kind === 'root-link' || kind === 'dangling-root') {
      rmSync(f.root, { recursive: true });
      symlinkSync(kind === 'root-link' ? f.directory : join(f.directory, 'absent'), f.root);
    }
    if (kind === 'damaged-connection') {
      const file = dirname(dingtalkConfigPath('broken-directory', f.root));
      writeFileSync(file, '{}', { mode: 0o600 });
    }
    expect(dingtalkConnectionCount(f.root)).toBe(1);
    expect(() => dingtalkRegistry(f.root)).toThrow('dingtalk_registry_unavailable');
  });

  it('also contains invalid path errors on the board hot path', () => {
    expect(dingtalkConnectionCount('/invalid\0root')).toBe(1);
    const parent = join(f.directory, 'file-parent'); writeFileSync(parent, 'not a directory');
    expect(dingtalkConnectionCount(join(parent, 'child'))).toBe(1);
  });
});
