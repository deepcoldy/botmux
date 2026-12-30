import './helpers/require-fenced-data-dir.js';
import type { ExecFileOptions } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHostPluginMarket, parseNpmPackFilename, PluginMarketError } from '../src/dashboard/plugin-market.js';
import { upsertInstalledPlugin } from '../src/services/plugin-registry-store.js';
import { buildPluginTgz } from './helpers/plugin-tar-fixture.js';

const npm = vi.hoisted(() => vi.fn<(args: string[]) => { stdout: string }>());
vi.mock('node:child_process', async original => {
  const actual = await original<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  const exec = promisify(actual.execFile);
  return {
    ...actual,
    execFile: Object.assign(vi.fn(), {
      [promisify.custom]: (command: string, args: string[], options: ExecFileOptions) => {
        if (command === 'npm') return npm(args);
        if (command === 'tar') return exec(command, args, options);
        throw new Error(`Unexpected command: ${command}`);
      },
    }),
  };
});

const unscoped = 'botmux-plugin-lark-cli-inbound';
const scoped = '@scope/plugin-name';
const version = '1.2.3';
const filename = 'plugin-1.2.3.tgz';
type PackEntry = { name: string; version: string; integrity: string; filename: string };
const npm11 = (entry: PackEntry) => JSON.stringify([entry]);
const npm12 = (entry: PackEntry) => JSON.stringify({ [entry.name]: entry });

describe('parseNpmPackFilename', () => {
  const plan = { packageName: scoped, version, integrity: 'sha512-expected' };
  const entry = { name: scoped, version, integrity: plan.integrity, filename };

  it.each([unscoped, scoped])('accepts one matching result for %s in either format', name => {
    for (const pack of [npm11, npm12]) {
      expect(parseNpmPackFilename(pack({ ...entry, name }), { ...plan, packageName: name })).toBe(filename);
    }
  });

  it('accepts tarball-only results when npm omits optional metadata', () => {
    const minimal = { filename: 'scope-plugin-name-1.2.3-rc.1+build.tgz' };
    for (const result of [[minimal], { [scoped]: minimal }]) {
      expect(parseNpmPackFilename(JSON.stringify(result), plan)).toBe(minimal.filename);
    }
  });

  it.each([
    '{', 'null', 'true', '123', '"text"', '[]', '{}', JSON.stringify([entry, entry]),
    JSON.stringify({ [scoped]: entry, [unscoped]: entry }), JSON.stringify({ '@scope/other': entry }),
    JSON.stringify({ [unscoped]: entry }), JSON.stringify({ 0: entry }),
  ])('rejects invalid or ambiguous output %s', stdout => {
    expect(() => parseNpmPackFilename(stdout, plan)).toThrow(PluginMarketError);
  });

  it('rejects the invalid __proto__ map key even if requested', () => {
    // Use raw JSON: an object literal's `__proto__` key sets the prototype and
    // is omitted by JSON.stringify, so it would not create the target own key.
    const stdout = '{"__proto__":{"filename":"plugin-1.2.3.tgz"}}';
    expect(() => parseNpmPackFilename(stdout, { ...plan, packageName: '__proto__' })).toThrow(PluginMarketError);
  });

  it.each(['constructor', 'prototype'])('accepts the valid npm package key %s in either format', key => {
    for (const pack of [npm11, npm12]) {
      const stdout = pack({ ...entry, name: key });
      expect(parseNpmPackFilename(stdout, { ...plan, packageName: key })).toBe(filename);
    }
  });

  it.each(['foo..bar-1.2.3.tgz', 'a..b.tgz'])('accepts consecutive dots in filename %s', tarball => {
    for (const result of [[{ filename: tarball }], { [scoped]: { filename: tarball } }]) {
      expect(parseNpmPackFilename(JSON.stringify(result), plan)).toBe(tarball);
    }
  });

  function rejectsEntry(value: unknown) {
    for (const result of [[value], { [scoped]: value }]) {
      expect(() => parseNpmPackFilename(JSON.stringify(result), plan)).toThrow(PluginMarketError);
    }
  }

  it.each<[string, unknown]>([
    ['null', null], ['array', [entry]], ['string', filename], ['number', 1], ['missing filename', {}],
    ['incorrect name', { ...entry, name: unscoped }], ['null name', { ...entry, name: null }],
    ['incorrect version', { ...entry, version: '2.0.0' }], ['non-string version', { ...entry, version: 1 }],
    ['incorrect integrity', { ...entry, integrity: 'sha512-other' }], ['empty integrity', { ...entry, integrity: '' }],
    ['reserved property', { ...entry, ['__proto__']: {} }],
  ])('rejects %s in either entry format', (_reason, value) => {
    rejectsEntry(value);
  });

  it.each([
    null, false, 1, '', ' ', '.tgz', 'file.tar', 'file.tgz\n', 'file\0.tgz',
    '/file.tgz', '../file.tgz', '..\\file.tgz', 'dir/file.tgz', 'dir\\file.tgz', 'C:\\file.tgz', 'C:file.tgz',
  ])('rejects unsafe filename %j in either format', value => {
    rejectsEntry({ filename: value });
  });
});

// Stub the catalog, npm and CLI handoff, but read and extract a real archive.
async function hostFixture(
  name: string,
  pack: (entry: PackEntry) => string,
  file: 'valid' | 'tampered' | 'symlink' = 'valid',
) {
  const home = mkdtempSync(join(process.env.SESSION_DATA_DIR!, 'market-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  const plugin = {
    id: 'sample', package: name, displayName: 'Sample', description: 'Fixture',
    repo: 'https://example.com/sample', categories: [], compatibility: { botmux: '*' },
  };
  vi.stubGlobal('fetch', async () => Response.json({ schemaVersion: 1, plugins: [plugin] }));
  const manifest = { schemaVersion: 1, id: plugin.id } as const;
  const bytes = buildPluginTgz({ name, version, keywords: ['botmux-plugin'], botmux: manifest });
  const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
  let archive = '';
  npm.mockImplementation(args => {
    if (args[0] === 'view') return { stdout: JSON.stringify({ version, 'dist.integrity': integrity }) };
    expect(args.slice(0, 2)).toEqual(['pack', `${name}@${version}`]);
    expect(args).toContain('--ignore-scripts');
    expect(args).toContain('--json');
    const dest = args.indexOf('--pack-destination');
    expect(dest).toBeGreaterThan(0);
    archive = join(args[dest + 1], filename);
    if (file === 'symlink') {
      writeFileSync(join(home, filename), bytes);
      symlinkSync(join(home, filename), archive);
    } else {
      writeFileSync(archive, file === 'tampered' ? Buffer.from('changed') : bytes);
    }
    return { stdout: pack({ name, version, integrity, filename }) };
  });
  const runCli = vi.fn(async (args: string[]) => {
    expect(args.slice(0, 4)).toEqual(['plugin', 'install-verified', `file:${archive}`, '--guard-json']);
    expect(JSON.parse(args[4])).toMatchObject({ packageName: name, version, integrity });
    expect(readFileSync(archive)).toEqual(bytes);
    upsertInstalledPlugin({
      id: plugin.id, packageName: name, version, manifest, integrity,
      source: { type: 'npm', spec: `${name}@${version}` }, installedAt: '', updatedAt: '',
    });
  });
  const market = createHostPluginMarket(() => false, { runCli });
  const plan = await market.prepare(plugin.id, 'owner');
  return { install: () => market.install(plan.nonce, true, 'owner'), runCli, archiveExists: () => existsSync(archive) };
}

describe('host plugin market npm pack', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    npm.mockReset();
  });

  for (const pack of [npm11, npm12]) {
    it.each([unscoped, scoped])(`installs the verified ${pack.name} archive for %s`, async name => {
      const fixture = await hostFixture(name, pack);
      await expect(fixture.install()).resolves.toEqual({ id: 'sample', version });
      expect(fixture.runCli).toHaveBeenCalledTimes(1);
      expect(fixture.archiveExists()).toBe(false);
    });

    it(`rejects tampered ${pack.name} bytes even when the reported integrity matches`, async () => {
      const fixture = await hostFixture(scoped, pack, 'tampered');
      await expect(fixture.install()).rejects.toMatchObject({ status: 409 });
      expect(fixture.runCli).not.toHaveBeenCalled();
      expect(fixture.archiveExists()).toBe(false);
    });
  }

  it.each<[string, (entry: PackEntry) => string]>([
    ['malformed JSON', () => '{'],
    ['multiple results', entry => JSON.stringify([entry, entry])],
    ['wrong package', entry => npm11({ ...entry, name: unscoped })],
    ['wrong version', entry => npm11({ ...entry, version: '1.2.4' })],
    ['wrong integrity', entry => npm11({ ...entry, integrity: 'mismatch' })],
    ['path traversal', entry => npm12({ ...entry, filename: `../${filename}` })],
    ['Windows path', entry => npm11({ ...entry, filename: `nested\\${filename}` })],
  ])('rejects %s before CLI handoff', async (_reason, pack) => {
    const fixture = await hostFixture(scoped, pack);
    await expect(fixture.install()).rejects.toMatchObject({ status: 502 });
    expect(fixture.runCli).not.toHaveBeenCalled();
  });

  it('rejects a symlink to a valid archive outside the download directory', async () => {
    const fixture = await hostFixture(unscoped, npm11, 'symlink');
    await expect(fixture.install()).rejects.toMatchObject({ status: 502 });
    expect(fixture.runCli).not.toHaveBeenCalled();
  });
});
