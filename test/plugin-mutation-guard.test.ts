import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { installLocalPlugin } from '../src/core/plugins/install.js';
import { getInstalledPlugin, readPluginRegistry, removeInstalledPlugin, writePluginRegistry } from '../src/services/plugin-registry-store.js';
import { pluginRecordHash, pluginRegistryRevision, assertPluginMutationGuard, type PluginMutationGuard } from '../src/core/plugins/mutation-guard.js';

let home = '';

function pkg(name: string, version: string, id = 'sample') {
  const path = join(home, `package-${name.replace(/\W/g, '')}-${version}`);
  mkdirSync(join(path, 'dist'), { recursive: true });
  writeFileSync(join(path, 'package.json'), JSON.stringify({ name, version, keywords: ['botmux-plugin'], botmux: { schemaVersion: 1, id } }));
  writeFileSync(join(path, 'dist/marker'), `${name}@${version}`);
  return path;
}

function guard(previous: unknown = undefined): PluginMutationGuard {
  return { id: 'sample', packageName: '@test/sample', version: '1.2.3', expectedState: pluginRecordHash(previous) };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'plugin-guard-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('locked plugin mutation preconditions', () => {
  it('commits a matching staged package into an unchanged empty slot', () => {
    installLocalPlugin(pkg('@test/sample', '1.2.3'), { guard: guard() });
    expect(getInstalledPlugin('sample')?.version).toBe('1.2.3');
  });

  it('refuses to overwrite a newly installed replacement after confirmation', () => {
    const confirmed = guard();
    installLocalPlugin(pkg('@human/replacement', '9.0.0'));
    expect(() => installLocalPlugin(pkg('@test/sample', '1.2.3'), { guard: confirmed })).toThrow();
    expect(getInstalledPlugin('sample')?.packageName).toBe('@human/replacement');
    expect(readFileSync(join(home, '.botmux/plugins/sample/dist/marker'), 'utf8')).toBe('@human/replacement@9.0.0');
  });

  it('validates the staged manifest before replacing any runtime', () => {
    expect(() => installLocalPlugin(pkg('@wrong/package', '1.2.3', 'unexpected'), { guard: guard() })).toThrow();
    expect(getInstalledPlugin('sample')).toBeUndefined();
    expect(getInstalledPlugin('unexpected')).toBeUndefined();
  });

  it('rejects a stale snapshot even when the desired package name is unchanged', () => {
    installLocalPlugin(pkg('@test/sample', '1.0.0'));
    const confirmed = guard(getInstalledPlugin('sample'));
    installLocalPlugin(pkg('@test/sample', '2.0.0'));
    expect(() => installLocalPlugin(pkg('@test/sample', '1.2.3'), { guard: confirmed })).toThrow();
    expect(getInstalledPlugin('sample')?.version).toBe('2.0.0');
  });

  it('revalidates the fixed local owner token at the locked commit', () => {
    mkdirSync(join(home, '.botmux'), { recursive: true });
    writeFileSync(join(home, '.botmux/.dashboard-token'), 'rotated');
    const confirmed = { ...guard(), authorityDigest: createHash('sha256').update('old-token').digest('hex') };
    expect(() => installLocalPlugin(pkg('@test/sample', '1.2.3'), { guard: confirmed })).toThrow();
    expect(getInstalledPlugin('sample')).toBeUndefined();
  });
});

describe('durable registry revision counter', () => {
  it('is absent before the first write and changes on every rewrite, even restoring identical bytes', () => {
    const absent = pluginRegistryRevision();
    writePluginRegistry({ schemaVersion: 1, plugins: {} });
    const first = pluginRegistryRevision();
    expect(first).not.toBe(absent);
    let previous = first;
    for (let cycle = 0; cycle < 50; cycle++) {
      installLocalPlugin(pkg('@test/sample', `1.0.${cycle}`));
      const afterInstall = pluginRegistryRevision();
      expect(afterInstall).not.toBe(previous);
      removeInstalledPlugin('sample');
      const afterRemove = pluginRegistryRevision();
      expect(afterRemove).not.toBe(afterInstall);
      expect(afterRemove).not.toBe(absent);
      previous = afterRemove;
    }
    expect(readPluginRegistry().revision).toBeGreaterThan(50);
  });

  it('deterministically rejects a stale empty-slot confirmation after install + uninstall', () => {
    const staleGuard: PluginMutationGuard = {
      id: 'sample', packageName: '@test/sample', version: '1.2.3',
      expectedState: null, expectedRevision: pluginRegistryRevision(),
    };
    installLocalPlugin(pkg('@test/sample', '1.2.3'));
    removeInstalledPlugin('sample');
    expect(() => assertPluginMutationGuard(staleGuard, undefined)).toThrow(/superseded/);
    const freshGuard: PluginMutationGuard = {
      id: 'sample', packageName: '@test/sample', version: '1.2.3',
      expectedState: null, expectedRevision: pluginRegistryRevision(),
    };
    expect(() => assertPluginMutationGuard(freshGuard, undefined)).not.toThrow();
  });

  it('round-trips the counter through parse and ignores malformed values', () => {
    const path = join(home, '.botmux/plugins-registry.json');
    mkdirSync(join(home, '.botmux'), { recursive: true });
    writeFileSync(path, JSON.stringify({ schemaVersion: 1, plugins: {}, revision: 7 }));
    expect(readPluginRegistry().revision).toBe(7);
    writeFileSync(path, JSON.stringify({ schemaVersion: 1, plugins: {}, revision: -1 }));
    expect(readPluginRegistry().revision).toBeUndefined();
    expect(pluginRegistryRevision()).toBe(pluginRegistryRevision());
  });

  it('treats a registry whose top-level JSON is not an object as revision 0', () => {
    const path = join(home, '.botmux/plugins-registry.json');
    mkdirSync(join(home, '.botmux'), { recursive: true });
    const legacy = (() => {
      writeFileSync(path, JSON.stringify({ schemaVersion: 1, plugins: {} }));
      return pluginRegistryRevision();
    })();
    for (const text of ['null', '[]', '42', '"x"']) {
      writeFileSync(path, text);
      expect(pluginRegistryRevision()).toBe(legacy);
    }
  });
});
