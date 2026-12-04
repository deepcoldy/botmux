import { createHash } from 'node:crypto';
import {
  chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dingtalkConfigId, dingtalkConfigPath, dingtalkRoot, ensureDingtalkPrivateDirectory, readDingtalkPrivateText } from '../src/im/dingtalk/config/discovery.js';
import {
  dingtalkDesiredStatePath, readDingtalkDesiredStates, setDingtalkDesiredState,
} from '../src/im/dingtalk/config/fleet-desired-state.js';
import { dingtalkFleetConfigHash, listDingtalkFleetConnections } from '../src/im/dingtalk/config/fleet-members.js';
import {
  DINGTALK_FLEET_MEMBER_ENV, DINGTALK_GATEWAY_NO_RESTART_EXIT_CODE,
  dingtalkFleetMemberName, isDingtalkFleetMemberName,
} from '../src/im/dingtalk/contract/fleet-member.js';
import { withFileLock } from '../src/utils/file-lock.js';
import { deferred, dingtalkTemp } from './helpers/dingtalk.js';

describe('DingTalk directory discovery and durable fleet intent', () => {
  let temp: ReturnType<typeof dingtalkTemp>;
  let root: string;
  beforeEach(() => {
    temp = dingtalkTemp();
    temp.directory = realpathSync(temp.directory);
    root = join(temp.directory, 'dingtalk');
  });
  afterEach(() => temp.cleanup());
  function connection(clientId: string, text?: string) {
    const file = dingtalkConfigPath(clientId, root);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    if (text !== undefined) writeFileSync(file, text, { mode: 0o600 });
    return { file, configId: dingtalkConfigId(file) };
  }

  it('normalizes the explicit root without loading .env and hashes client folders separately from config identity', () => {
    writeFileSync(join(temp.directory, '.env'), 'BOTMUX_DINGTALK_ROOT=/never-read\n', { mode: 0o600 });
    expect(dingtalkRoot({ HOME: temp.directory })).toBe(join(temp.directory, '.botmux', 'dingtalk'));
    expect(dingtalkRoot({ HOME: '/unused', BOTMUX_DINGTALK_ROOT: `${root}/../chosen` })).toBe(join(temp.directory, 'chosen'));
    expect(dingtalkRoot({ BOTMUX_DINGTALK_ROOT: 'relative-root' })).toBe(resolve('relative-root'));
    const clientId = '../../untrusted-client';
    const file = dingtalkConfigPath(clientId, root);
    expect(file).toBe(join(root, 'connections', createHash('sha256').update(clientId).digest('hex'), 'config.json'));
    expect(dingtalkConfigId(file)).toBe(createHash('sha256').update(resolve(file)).digest('hex'));
    expect(dingtalkConfigId(`${dirname(file)}/./config.json`)).toBe(dingtalkConfigId(file));
    expect(dingtalkConfigId(file)).not.toBe(dingtalkConfigId(dingtalkConfigPath(clientId, join(temp.directory, 'elsewhere'))));
  });

  it('exposes the agreed cross-process naming and no-restart contract', () => {
    const id = dingtalkConfigId(dingtalkConfigPath('client', root));
    const name = dingtalkFleetMemberName(id);
    expect(name).toBe(`dingtalk-${id.slice(0, 12)}`);
    expect(isDingtalkFleetMemberName(name)).toBe(true);
    for (const invalid of [null, {}, `wecom-${id.slice(0, 12)}`, 'dingtalk-../bad', `dingtalk-${id}`, name.toUpperCase()]) {
      expect(isDingtalkFleetMemberName(invalid)).toBe(false);
    }
    expect(() => dingtalkFleetMemberName('../bad')).toThrow();
    expect(DINGTALK_GATEWAY_NO_RESTART_EXIT_CODE).toBe(78);
    expect(DINGTALK_FLEET_MEMBER_ENV).toBe('BOTMUX_DINGTALK_FLEET_MEMBER');
  });

  it('returns an empty snapshot for an absent root without creating anything', () => {
    expect(listDingtalkFleetConnections(root)).toEqual([]);
    expect(readDingtalkDesiredStates(root)).toEqual({});
    expect(existsSync(root)).toBe(false);
  });

  it('reports present, missing and unsafe config leaves, including malformed text without hiding the member', async () => {
    const present = connection('present', 'not JSON: runtime will diagnose');
    const missing = connection('missing');
    const unsafe = connection('unsafe', 'must not be read');
    chmodSync(unsafe.file, 0o644);
    await setDingtalkDesiredState(present.configId, 'running', root);
    await setDingtalkDesiredState(missing.configId, 'stopped', root);
    const result = listDingtalkFleetConnections(root);
    expect(result).toHaveLength(3);
    const byId = Object.fromEntries(result.map(member => [member.configId, member]));
    expect(byId[present.configId]).toEqual({
      ...present, memberName: dingtalkFleetMemberName(present.configId), desired: 'running',
      config: { presence: 'present', text: 'not JSON: runtime will diagnose' },
    });
    expect(byId[missing.configId]).toMatchObject({ desired: 'stopped', config: { presence: 'missing' } });
    expect(byId[unsafe.configId]).toMatchObject({ desired: 'unrecorded', config: { presence: 'unreadable' } });
    expect(JSON.stringify(byId[unsafe.configId])).not.toContain('must not be read');
  });

  it('discovers only owned hashed folders, never a registry path or a desired-state-only connection', async () => {
    const known = connection('known', '{}');
    const foreign = join(temp.directory, 'foreign.json');
    writeFileSync(foreign, 'external-config', { mode: 0o600 });
    writeFileSync(join(root, 'config-registry.json'), JSON.stringify({ version: 1, paths: [foreign] }), { mode: 0o600 });
    for (const name of ['not-a-connection', 'a'.repeat(63), 'A'.repeat(64)]) {
      mkdirSync(join(root, 'connections', name), { mode: 0o700 });
    }
    await setDingtalkDesiredState(dingtalkConfigId(foreign), 'running', root);
    expect(listDingtalkFleetConnections(root).map(member => member.file)).toEqual([known.file]);
    expect(readDingtalkDesiredStates(root)[dingtalkConfigId(foreign)]?.desired).toBe('running');
  });

  it.each(['root-file', 'connections-file', 'hashed-file', 'hashed-symlink', 'connections-symlink', 'root-symlink', 'public-registry'])(
    'fails closed on a corrupt directory registry: %s', kind => {
      const target = join(temp.directory, 'target');
      mkdirSync(target, { mode: 0o700 });
      if (kind === 'root-file') writeFileSync(root, '{}', { mode: 0o600 });
      else if (kind === 'root-symlink') symlinkSync(target, root);
      else {
        mkdirSync(root, { mode: 0o700 });
        if (kind === 'connections-file') writeFileSync(join(root, 'connections'), '{}', { mode: 0o600 });
        else if (kind === 'connections-symlink') symlinkSync(target, join(root, 'connections'));
        else {
          mkdirSync(join(root, 'connections'), { mode: 0o700 });
          if (kind === 'public-registry') chmodSync(join(root, 'connections'), 0o755);
          else if (kind === 'hashed-file') writeFileSync(dirname(dingtalkConfigPath('bad', root)), '{}', { mode: 0o600 });
          else symlinkSync(target, dirname(dingtalkConfigPath('bad', root)));
        }
      }
      expect(() => listDingtalkFleetConnections(root)).toThrow(/^dingtalk_fleet_unavailable$/);
      expect(readdirSync(target)).toEqual([]);
    },
  );

  it.each(['existing', 'dangling'])('reports a %s config symlink as unreadable, never missing/present', kind => {
    const item = connection('symlink');
    const target = join(temp.directory, 'external-secret');
    if (kind === 'existing') writeFileSync(target, 'sensitive-external-text', { mode: 0o600 });
    symlinkSync(target, item.file);
    const members = listDingtalkFleetConnections(root);
    expect(members[0]?.config.presence).toBe('unreadable');
    expect(JSON.stringify(members)).not.toContain('sensitive-external-text');
  });

  it('merges concurrent desired-state updates rather than losing another connection', async () => {
    const ids = Array.from({ length: 12 }, (_, index) => dingtalkConfigId(dingtalkConfigPath(`client-${index}`, root)));
    await Promise.all(ids.map((id, index) => setDingtalkDesiredState(id, index % 2 ? 'stopped' : 'running', root)));
    const first = readDingtalkDesiredStates(root);
    expect(Object.keys(first).sort()).toEqual([...ids].sort());
    for (const [index, id] of ids.entries()) {
      expect(first[id]!.desired).toBe(index % 2 ? 'stopped' : 'running');
      expect(new Date(first[id]!.updatedAt).toISOString()).toBe(first[id]!.updatedAt);
    }
    await setDingtalkDesiredState(ids[0]!, 'stopped', root);
    const second = readDingtalkDesiredStates(root);
    expect(second[ids[0]!]!.desired).toBe('stopped');
    for (const id of ids.slice(1)) expect(second[id]).toEqual(first[id]);
    expect(statSync(dingtalkDesiredStatePath(root)).mode & 0o777).toBe(0o600);
    expect(statSync(root).mode & 0o777).toBe(0o700);
    expect(readdirSync(root)).toEqual(['fleet-desired.json']);
  });

  it('re-reads under the shared lock so intent recorded during the wait survives', async () => {
    mkdirSync(root, { mode: 0o700 });
    const file = dingtalkDesiredStatePath(root);
    const alice = dingtalkConfigId(dingtalkConfigPath('alice', root));
    const bob = dingtalkConfigId(dingtalkConfigPath('bob', root));
    const entered = deferred<void>();
    const release = deferred<void>();
    const holder = withFileLock(file, async () => { entered.resolve(); await release.promise; });
    await entered.promise;
    const pending = setDingtalkDesiredState(alice, 'running', root);
    const bobRecord = { desired: 'stopped', updatedAt: '2026-12-01T00:00:00.000Z' };
    try {
      writeFileSync(file, JSON.stringify({ version: 1, connections: { [bob]: bobRecord } }), { mode: 0o600 });
    } finally { release.resolve(); }
    await holder;
    await pending;
    expect(readDingtalkDesiredStates(root)).toMatchObject({ [alice]: { desired: 'running' }, [bob]: bobRecord });
  });

  it('never converts corrupt desired state into empty intent or repairs it by overwriting', async () => {
    mkdirSync(root, { mode: 0o700 });
    const id = dingtalkConfigId(dingtalkConfigPath('client', root));
    for (const invalid of [
      'not-json-secret', 'null', '[]', '{}',
      JSON.stringify({ version: 2, connections: {} }),
      JSON.stringify({ version: 1, connections: [] }),
      JSON.stringify({ version: 1, connections: { '../path': { desired: 'running', updatedAt: new Date().toISOString() } } }),
      JSON.stringify({ version: 1, connections: { [id]: { desired: 'other', updatedAt: new Date().toISOString() } } }),
      JSON.stringify({ version: 1, connections: { [id]: { desired: 'running', updatedAt: 'not-a-date' } } }),
      JSON.stringify({ version: 1, connections: {}, unexpected: 'must not discard' }),
    ]) {
      writeFileSync(dingtalkDesiredStatePath(root), invalid, { mode: 0o600 });
      expect(() => readDingtalkDesiredStates(root)).toThrow(/^dingtalk_desired_state_unavailable$/);
      // Also fails without a connections directory: corruption is not absence.
      expect(() => listDingtalkFleetConnections(root)).toThrow(/^dingtalk_fleet_unavailable$/);
      await expect(setDingtalkDesiredState(id, 'running', root)).rejects.toThrow();
      expect(readFileSync(dingtalkDesiredStatePath(root), 'utf8')).toBe(invalid);
    }
  });

  it.each(['public', 'symlink', 'dangling', 'directory'])('refuses an unsafe desired-state leaf: %s', async kind => {
    mkdirSync(root, { mode: 0o700 });
    const file = dingtalkDesiredStatePath(root);
    const target = join(temp.directory, 'target');
    if (kind === 'public') writeFileSync(file, '{}', { mode: 0o644 });
    else if (kind === 'directory') mkdirSync(file, { mode: 0o700 });
    else {
      if (kind === 'symlink') writeFileSync(target, 'private-target', { mode: 0o600 });
      symlinkSync(target, file);
    }
    expect(() => readDingtalkDesiredStates(root)).toThrow();
    expect(() => listDingtalkFleetConnections(root)).toThrow();
    await expect(setDingtalkDesiredState('a'.repeat(64), 'running', root)).rejects.toThrow();
    if (kind === 'symlink') expect(readFileSync(target, 'utf8')).toBe('private-target');
  });

  it('rejects invalid desired-state arguments without creating state', async () => {
    await expect(setDingtalkDesiredState('../bad', 'running', root)).rejects.toThrow();
    await expect(setDingtalkDesiredState('a'.repeat(64), 'unknown' as 'running', root)).rejects.toThrow();
    expect(existsSync(root)).toBe(false);
  });

  it('hashes the exact configuration text so a change is visible to the fleet', () => {
    expect(dingtalkFleetConfigHash('{}')).toBe(dingtalkFleetConfigHash('{}'));
    expect(dingtalkFleetConfigHash('{}')).not.toBe(dingtalkFleetConfigHash('{}\n'));
  });
  it.each([0o755,0o775])('accepts host HOME aliases/ancestor mode %s but keeps one canonical member identity', async mode => {
    const home=join(temp.directory,'mounted-home'),alias=join(temp.directory,'home-alias');
    mkdirSync(home,{mode});chmodSync(home,mode);symlinkSync(home,alias);
    root=join(home,'.botmux','dingtalk');
    const aliasedRoot=join(alias,'.botmux','dingtalk');
    expect(dingtalkRoot({HOME:alias})).toBe(root);
    const before=dingtalkConfigId(dingtalkConfigPath('alias-client',aliasedRoot));
    const item=connection('alias-client','{}');
    const aliasFile=join(alias,relative(home,item.file));
    expect(dingtalkConfigId(aliasFile)).toBe(item.configId);
    expect(item.configId).toBe(before);
    await expect(setDingtalkDesiredState(before,'running',aliasedRoot)).resolves.toBeUndefined();
    expect(listDingtalkFleetConnections(aliasedRoot)).toEqual(listDingtalkFleetConnections(root));
    expect(listDingtalkFleetConnections(root)[0]?.desired).toBe('running');
    expect(readDingtalkPrivateText(aliasFile,root)).toBe('{}');
    expect(statSync(home).mode&0o777).toBe(mode); // never chmod host ancestors
    expect(statSync(root).mode&0o777).toBe(0o700);
    chmodSync(join(root,'connections'),0o775);
    expect(()=>readDingtalkPrivateText(aliasFile,root)).toThrow();
  });
  it('does not let realpath normalization hide an internal symlink or escape the explicit private root', () => {
    const item=connection('source','{}'),other=connection('destination','safe');
    const alias=join(dirname(item.file),'alias');
    symlinkSync(dirname(other.file),alias);
    expect(()=>readDingtalkPrivateText(join(alias,'config.json'),root)).toThrow();
    expect(()=>ensureDingtalkPrivateDirectory(join(temp.directory,'outside'),root)).toThrow();
    expect(existsSync(join(temp.directory,'outside'))).toBe(false);
  });
});
