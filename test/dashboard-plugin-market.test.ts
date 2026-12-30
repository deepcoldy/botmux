import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  createPluginMarket, normalizePluginMarket, parseNpmViewMetadata, PluginMarketError,
  verifyPluginArchive,
  type MarketInstalledPlugin, type PluginInstallPlan, type PluginMarketDependencies,
} from '../src/dashboard/plugin-market.js';
import { pluginRecordHash } from '../src/core/plugins/mutation-guard.js';

const entry = {
  id: 'sample', package: '@test/plugin-sample', displayName: 'Sample',
  description: 'An example', repo: 'https://example.com/sample',
  categories: ['mcp'], compatibility: { botmux: '>=3.56.0' },
};
const bytes = Buffer.from('verified plugin archive');
const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
const manifest = {
  name: entry.package, version: '1.2.3', keywords: ['botmux-plugin'],
  botmux: { schemaVersion: 1, id: entry.id, displayName: entry.displayName },
};
function fixture(overrides: Partial<PluginMarketDependencies> = {}) {
  const installed = new Map<string, MarketInstalledPlugin>();
  let clock = 1000;
  let enabled = false;
  let stopped = true;
  let revision = 0;
  const deps: PluginMarketDependencies = {
    fetchCatalog: vi.fn(async () => ({ schemaVersion: 1, plugins: [entry] })),
    metadata: vi.fn(async () => ({ version: '1.2.3', integrity })),
    now: () => clock,
    revision: () => String(revision),
    installed: id => installed.get(id),
    isEnabled: () => enabled,
    assertStopped: () => { if (!stopped) throw new Error('service is running'); },
    install: vi.fn(async plan => { installed.set(plan.id, plan); revision++; }),
    uninstall: vi.fn(async guard => { installed.delete(guard.id); revision++; }),
    ...overrides,
  };
  return {
    market: createPluginMarket(deps), deps, installed,
    advance: (ms: number) => { clock += ms; },
    enable: (value: boolean) => { enabled = value; },
    stop: (value: boolean) => { stopped = value; },
  };
}

describe('native plugin market', () => {
  it('rejects malformed catalog entries, duplicate ids and executable links', () => {
    expect(() => normalizePluginMarket({ schemaVersion: 1, plugins: [entry, entry] })).toThrow();
    for (const bad of [{ package: '--script' }, { docs: 'javascript:alert(1)' }, { id: '../escape' }]) {
      expect(() => normalizePluginMarket({ schemaVersion: 1, plugins: [{ ...entry, ...bad }] })).toThrow();
    }
  });
  it('deduplicates loads and retains a last-known catalog on failure', async () => {
    const f = fixture();
    await Promise.all([f.market.catalog(), f.market.catalog()]);
    expect(f.deps.fetchCatalog).toHaveBeenCalledTimes(1);
    vi.mocked(f.deps.fetchCatalog).mockRejectedValue(new Error('offline'));
    expect(await f.market.catalog(true)).toMatchObject({ items: [entry], stale: true, available: true });
  });
  it('degrades to an unavailable empty catalog when there is no cache', async () => {
    const f = fixture({ fetchCatalog: async () => { throw new Error('offline'); } });
    expect(await f.market.catalog()).toEqual({ items: [], stale: true, available: false });
  });
  it('can check an unchanged installed archive without stopping a running service or reserving a confirmation', async () => {
    const f = fixture();
    f.installed.set('sample', { id: 'sample', packageName: entry.package, version: '1.2.3', integrity,
      source: { type: 'npm', spec: entry.package + '@1.2.3' } });
    f.stop(false);
    for (let i = 0; i < 101; i++) {
      await expect(f.market.prepare('sample', 'owner', true)).resolves.toEqual({ currentVersion: '1.2.3' });
    }
    expect(f.deps.install).not.toHaveBeenCalled();
    await expect(f.market.prepare('sample', 'owner')).rejects.toThrow('停止');
  });

  it.each(['different version', 'different integrity', 'local source', 'unverified install'] as const)(
    'still requires confirmation for a %s', async difference => {
      const f = fixture();
      f.installed.set('sample', { id: 'sample', packageName: entry.package, version: difference === 'different version' ? '1.1.0' : '1.2.3',
        source: { type: difference === 'local source' ? 'local' : 'npm', spec: entry.package },
        integrity: difference === 'different integrity' ? 'another archive' : difference === 'unverified install' ? undefined : integrity });
      const result = await f.market.prepare('sample', 'owner', true);
      expect(result).toMatchObject({ version: '1.2.3', expectedState: expect.any(String), nonce: expect.any(String) });
      expect(f.deps.install).not.toHaveBeenCalled();
    });

  it('rejects a removed installation or registry change during the check', async () => {
    const f = fixture();
    await expect(f.market.prepare('sample', 'owner', true)).rejects.toThrow('已变化');
    f.installed.set('sample', { id: 'sample', packageName: entry.package, version: '1.2.3', integrity,
      source: { type: 'npm', spec: entry.package } });
    vi.mocked(f.deps.metadata).mockImplementationOnce(async () => {
      f.installed.delete('sample');
      return { version: '1.2.3', integrity };
    });
    await expect(f.market.prepare('sample', 'owner', true)).rejects.toThrow('已变化');
  });

  it('installs a fixed version only after explicit confirmation by its original principal', async () => {
    const f = fixture();
    const plan = await f.market.prepare('sample', 'owner-A');
    expect(plan).not.toHaveProperty('principal');
    await expect(f.market.install(plan.nonce, true, 'owner-B')).rejects.toThrow();
    await expect(f.market.install(plan.nonce, false, 'owner-A')).rejects.toThrow();
    expect(f.deps.install).not.toHaveBeenCalled();
    expect(await f.market.install(plan.nonce, true, 'owner-A')).toEqual({ id: 'sample', version: '1.2.3' });
    await expect(f.market.install(plan.nonce, true, 'owner-A')).rejects.toThrow();
    expect(f.deps.install).toHaveBeenCalledTimes(1);
  });
  it('expires pending confirmation without starting an install', async () => {
    const f = fixture();
    const plan = await f.market.prepare('sample', 'owner');
    f.advance(300_001);
    await expect(f.market.install(plan.nonce, true, 'owner')).rejects.toThrow();
    expect(f.deps.install).not.toHaveBeenCalled();
  });
  it('refuses id collisions at both preparation and confirmation', async () => {
    const f = fixture();
    const plan = await f.market.prepare('sample', 'owner');
    f.installed.set('sample', { id: 'sample', packageName: '@other/sample', version: '1.0.0' });
    await expect(f.market.prepare('sample', 'owner')).rejects.toThrow();
    await expect(f.market.install(plan.nonce, true, 'owner')).rejects.toThrow();
    expect(f.deps.install).not.toHaveBeenCalled();
  });
  it('rechecks service state when a human starts it after preparation', async () => {
    const f = fixture();
    const plan = await f.market.prepare('sample', 'owner');
    f.stop(false);
    await expect(f.market.install(plan.nonce, true, 'owner')).rejects.toThrow();
    expect(f.deps.install).not.toHaveBeenCalled();
  });
  it('serializes long operations and prevents replay during a pending install', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const f = fixture();
    vi.mocked(f.deps.install).mockImplementation(async plan => { await gate; f.installed.set(plan.id, plan); });
    const a = await f.market.prepare('sample', 'owner');
    const b = await f.market.prepare('sample', 'owner');
    const running = f.market.install(a.nonce, true, 'owner');
    await expect(f.market.install(b.nonce, true, 'owner')).rejects.toThrow();
    await expect(f.market.install(a.nonce, true, 'owner')).rejects.toThrow();
    release();
    await running;
    expect(f.deps.install).toHaveBeenCalledTimes(1);
  });
  it('releases the operation guard after partial failure but never reuses a nonce', async () => {
    const f = fixture();
    vi.mocked(f.deps.install).mockRejectedValueOnce(new Error('download failed'));
    const first = await f.market.prepare('sample', 'owner');
    await expect(f.market.install(first.nonce, true, 'owner')).rejects.toThrow();
    await expect(f.market.install(first.nonce, true, 'owner')).rejects.toThrow();
    const next = await f.market.prepare('sample', 'owner');
    await expect(f.market.install(next.nonce, true, 'owner')).resolves.toHaveProperty('id', 'sample');
  });
  it('does not claim successful installation when registry readback is missing', async () => {
    const f = fixture({ install: async () => {} });
    const plan = await f.market.prepare('sample', 'owner');
    await expect(f.market.install(plan.nonce, true, 'owner')).rejects.toThrow();
  });
  it('protects active scopes, running services and changed versions during uninstall', async () => {
    const f = fixture();
    f.installed.set('sample', { id: 'sample', packageName: entry.package, version: '1.2.3' });
    const request = { id: 'sample', packageName: entry.package, version: '1.2.3', expectedState: pluginRecordHash(f.installed.get('sample')), confirm: true };
    f.enable(true);
    await expect(f.market.uninstall(request)).rejects.toThrow();
    f.enable(false); f.stop(false);
    await expect(f.market.uninstall(request)).rejects.toThrow();
    f.stop(true);
    await expect(f.market.uninstall({ ...request, version: '0.1.0' })).rejects.toThrow();
    expect(f.deps.uninstall).not.toHaveBeenCalled();
    await f.market.uninstall(request);
    expect(f.installed.size).toBe(0);
  });
  it('rejects missing confirmation or unknown plugins for uninstall', async () => {
    const f = fixture();
    await expect(f.market.uninstall({ id: 'sample', version: '1.2.3' })).rejects.toThrow();
    await expect(f.market.uninstall({ id: 'sample', version: '1.2.3', confirm: true })).rejects.toThrow();
    expect(f.deps.uninstall).not.toHaveBeenCalled();
  });
  it('validates exact archive integrity and all package identities before invoking the installer', () => {
    const plan: PluginInstallPlan = { nonce: 'nonce', id: 'sample', packageName: entry.package, version: '1.2.3', integrity, expiresAt: 9999, expectedState: null, expectedRevision: '0'.repeat(64) };
    expect(() => verifyPluginArchive(bytes, manifest, plan)).not.toThrow();
    expect(() => verifyPluginArchive(Buffer.from('tampered'), manifest, plan)).toThrow();
    expect(() => verifyPluginArchive(bytes, { ...manifest, name: '@other/name' }, plan)).toThrow();
    expect(() => verifyPluginArchive(bytes, { ...manifest, version: '2.0.0' }, plan)).toThrow();
    expect(() => verifyPluginArchive(bytes, { ...manifest, botmux: { ...manifest.botmux, id: 'other' } }, plan)).toThrow();
    const expectedSha256 = createHash('sha256').update(bytes).digest('hex');
    expect(() => verifyPluginArchive(bytes, manifest, { ...plan, expectedSha256 })).not.toThrow();
    expect(() => verifyPluginArchive(bytes, manifest, { ...plan, expectedSha256: '0'.repeat(64) })).toThrow();
  });

  it('supports official flag and npm / github-release distribution in schemaVersion 1 catalog while rejecting malformed distributions', () => {
    const ghEntry = {
      id: 'github',
      package: '@botmux-ai/plugin-github',
      displayName: 'GitHub',
      description: 'Official GitHub integration',
      repo: 'https://github.com/botmux-ai/botmux-plugin-github',
      categories: ['vcs'],
      compatibility: { botmux: '>=3.56.0' },
      official: true,
      distribution: {
        type: 'github-release' as const,
        repo: 'botmux-ai/botmux-plugin-github',
        assetPattern: 'botmux-plugin-github-*.tgz',
      },
    };
    const npmEntry = { ...entry, distribution: { type: 'npm' as const } };
    expect(normalizePluginMarket({ schemaVersion: 1, plugins: [entry, npmEntry.id === entry.id ? { ...npmEntry, id: 'sample-npm' } : npmEntry, ghEntry] }))
      .toHaveLength(3);

    for (const badDistribution of [
      { type: 'http', url: 'https://example.com/a.tgz' },
      { type: 'github-release', repo: '../evil/repo' },
      { type: 'github-release', repo: 'https://github.com/a/b' },
      { type: 'github-release', repo: 'botmux-ai/botmux-plugin-github', assetPattern: '../escape.tgz' },
    ]) {
      expect(() => normalizePluginMarket({
        schemaVersion: 1,
        plugins: [{ ...ghEntry, distribution: badDistribution }],
      })).toThrow();
    }
  });

  it('locks github-release downloadUrl, tag, asset and sha512 in PendingPlan and installs via locked plan without re-resolving', async () => {
    const ghEntry = {
      id: 'github',
      package: '@botmux-ai/plugin-github',
      displayName: 'GitHub',
      description: 'Official GitHub integration',
      repo: 'https://github.com/botmux-ai/botmux-plugin-github',
      categories: ['vcs'],
      compatibility: { botmux: '>=3.56.0' },
      official: true,
      distribution: {
        type: 'github-release' as const,
        repo: 'botmux-ai/botmux-plugin-github',
        assetPattern: 'botmux-plugin-github-*.tgz',
      },
    };
    const downloadUrl = 'https://github.com/botmux-ai/botmux-plugin-github/releases/download/v0.1.0/botmux-plugin-github-0.1.0.tgz';
    const resolveGithubRelease = vi.fn(async () => ({
      version: '0.1.0',
      integrity,
      downloadUrl,
      releaseTag: 'v0.1.0',
      releaseRepo: 'botmux-ai/botmux-plugin-github',
      releaseAsset: 'botmux-plugin-github-0.1.0.tgz',
    }));
    const f = fixture({
      fetchCatalog: vi.fn(async () => ({ schemaVersion: 1, plugins: [entry, ghEntry] })),
      resolveGithubRelease,
    });

    // npm entry still uses npm metadata and stamps sourceType: 'npm'.
    const npmPlan = await f.market.prepare('sample', 'owner-A');
    expect(npmPlan.sourceType).toBe('npm');
    expect(f.deps.metadata).toHaveBeenCalledWith(entry.package);

    // github-release entry uses resolveGithubRelease and locks exact downloadUrl + tag + integrity.
    const ghPlan = await f.market.prepare('github', 'owner-A');
    expect(resolveGithubRelease).toHaveBeenCalledTimes(1);
    expect(resolveGithubRelease).toHaveBeenCalledWith({
      repo: 'botmux-ai/botmux-plugin-github',
      assetPattern: 'botmux-plugin-github-*.tgz',
    });
    expect(ghPlan).toMatchObject({
      id: 'github',
      packageName: '@botmux-ai/plugin-github',
      version: '0.1.0',
      integrity,
      sourceType: 'github-release',
      downloadUrl,
      releaseRepo: 'botmux-ai/botmux-plugin-github',
      releaseTag: 'v0.1.0',
      releaseAsset: 'botmux-plugin-github-0.1.0.tgz',
    });
    expect(ghPlan).not.toHaveProperty('principal');

    // Confirming installs strictly from the locked plan without calling resolveGithubRelease again.
    expect(await f.market.install(ghPlan.nonce, true, 'owner-A')).toEqual({ id: 'github', version: '0.1.0' });
    expect(resolveGithubRelease).toHaveBeenCalledTimes(1);
    const pinnedSource = { type: 'github-release' as const, repo: ghPlan.releaseRepo!,
      tag: ghPlan.releaseTag!, asset: ghPlan.releaseAsset!, integrity: ghPlan.integrity };
    const current = { id: 'github', packageName: ghPlan.packageName, version: ghPlan.version, source: pinnedSource };
    f.installed.set('github', current);
    await expect(f.market.prepare('github', 'owner-A', true)).resolves.toEqual({ currentVersion: ghPlan.version });
    for (const different of [{ repo: 'other/repo' }, { tag: 'different' }, { asset: 'other.tgz' }, { integrity: 'different' }]) {
      f.installed.set('github', { ...current, source: { ...pinnedSource, ...different } });
      await expect(f.market.prepare('github', 'owner-A', true)).resolves.toMatchObject({ nonce: expect.any(String) });
    }
    expect(f.deps.install).toHaveBeenCalledWith(expect.objectContaining({
      sourceType: 'github-release',
      downloadUrl,
      releaseTag: 'v0.1.0',
      integrity,
    }));

    // Disallowed downloadUrl returned by resolver must fail closed during prepare().
    resolveGithubRelease.mockResolvedValueOnce({
      version: '0.1.1',
      integrity,
      downloadUrl: 'https://evil.example.com/botmux-plugin-github-0.1.1.tgz',
      releaseTag: 'v0.1.1',
      releaseRepo: 'botmux-ai/botmux-plugin-github',
      releaseAsset: 'botmux-plugin-github-0.1.1.tgz',
    });
    await expect(f.market.prepare('github', 'owner-A')).rejects.toMatchObject({ status: 502 });
  });
});

describe('parseNpmViewMetadata', () => {
  const metadata = { version: '1.2.3', 'dist.integrity': integrity };
  const parse = (stdout: string) => () => parseNpmViewMetadata(stdout);
  const expectRejected = (stdout: string) => {
    try {
      parseNpmViewMetadata(stdout);
      throw new Error('expected parseNpmViewMetadata to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(PluginMarketError);
      expect((error as PluginMarketError).status).toBe(502);
      expect((error as Error).message).toBe('无法核验软件包版本或完整性');
    }
  };

  it('accepts the npm 11 object form', () => {
    expect(parseNpmViewMetadata(JSON.stringify(metadata)))
      .toEqual({ version: '1.2.3', integrity });
  });

  it('accepts the npm 12 single-element array form', () => {
    expect(parseNpmViewMetadata(JSON.stringify([metadata])))
      .toEqual({ version: '1.2.3', integrity });
  });

  it('accepts nested dist.integrity in both object and array forms', () => {
    const nested = { version: '1.2.3', dist: { integrity } };
    expect(parseNpmViewMetadata(JSON.stringify(nested)))
      .toEqual({ version: '1.2.3', integrity });
    expect(parseNpmViewMetadata(JSON.stringify([nested])))
      .toEqual({ version: '1.2.3', integrity });
  });

  it('tolerates surrounding whitespace in stdout', () => {
    expect(parseNpmViewMetadata(`\n  ${JSON.stringify(metadata)}  \n`))
      .toEqual({ version: '1.2.3', integrity });
  });

  it.each([
    ['empty array', '[]'],
    ['multiple element array', JSON.stringify([metadata, metadata])],
    ['null top level', 'null'],
    ['string top level', '"1.2.3"'],
    ['number top level', '42'],
    ['boolean top level', 'true'],
    ['empty object', '{}'],
    ['array with null element', '[null]'],
    ['array with primitive element', '["1.2.3"]'],
    ['array with empty object', '[{}]'],
    ['missing version', JSON.stringify({ 'dist.integrity': integrity })],
    ['missing integrity', JSON.stringify({ version: '1.2.3' })],
    ['blank version', JSON.stringify({ version: '  ', 'dist.integrity': integrity })],
    ['blank integrity', JSON.stringify({ version: '1.2.3', 'dist.integrity': '   ' })],
    ['non-string version', JSON.stringify({ version: 1, 'dist.integrity': integrity })],
    ['non-string integrity', JSON.stringify({ version: '1.2.3', 'dist.integrity': 5 })],
    ['null version', JSON.stringify({ version: null, 'dist.integrity': integrity })],
    ['null integrity', JSON.stringify({ version: '1.2.3', 'dist.integrity': null })],
    ['malformed JSON', '{not-json'],
    ['empty stdout', ''],
  ])('fails closed for %s', (_label, stdout) => {
    expect(parse(stdout)).toThrow(PluginMarketError);
    expectRejected(stdout);
  });

  it('does not fall back to nested integrity when the explicit flat key is invalid', () => {
    const conflicting = {
      version: '1.2.3',
      'dist.integrity': 123,
      dist: { integrity },
    };
    expectRejected(JSON.stringify(conflicting));
  });
});
