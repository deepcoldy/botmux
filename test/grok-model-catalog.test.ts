import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGrokAdapter } from '../src/adapters/cli/grok.js';
import { CLI_MODEL_CHOICES } from '../src/adapters/cli/model-choices.js';
import { grokReasoningEffortsForModel } from '../src/services/codex-reasoning-effort.js';
import { grokHome } from '../src/services/grok-paths.js';
import { buildModelChoicesResponse } from '../src/services/model-catalog.js';
import { spawnSyncTsEvalWithRepoImports } from './helpers/ts-runner.js';

const commonEfforts = [{ id: 'high' }, { id: 'medium' }, { id: 'low' }];
const extendedEfforts = [{ id: 'xhigh' }, ...commonEfforts];
const cache = {
  models: {
    'grok-4.7': { info: { id: 'grok-4.7', name: 'Grok 4.7', reasoning_efforts: extendedEfforts } },
    'grok-4.7-build-fast': { info: { id: 'grok-4.7-build-fast', reasoning_efforts: extendedEfforts } },
    'grok-4.6': { info: { id: 'grok-4.6', reasoning_efforts: extendedEfforts } },
    'grok-4.5': { info: { id: 'grok-4.5', reasoning_efforts: commonEfforts } },
  },
};

const adapter = createGrokAdapter(process.execPath);
let home: string;
let cachePath: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'botmux-grok-models-'));
  cachePath = join(home, 'models_cache.json');
  vi.stubEnv('GROK_HOME', home);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function writeCache(value: unknown): void {
  writeFileSync(cachePath, JSON.stringify(value));
}

describe('Grok model discovery', () => {
  it('lists cache slugs in cache order', async () => {
    writeCache(cache);
    expect(await adapter.detectModels?.()).toEqual(Object.keys(cache.models));
  });

  it('uses the supplied GROK_HOME for both adapter methods', async () => {
    writeCache(cache);
    const probeHome = mkdtempSync(join(home, 'probe-'));
    writeFileSync(join(probeHome, 'models_cache.json'), JSON.stringify({
      models: { example: { info: { id: 'probe-model' } } },
    }));
    const options = { env: { GROK_HOME: probeHome } };
    expect(await adapter.detectModels?.()).toEqual(Object.keys(cache.models));
    expect(await adapter.detectModels?.(options)).toEqual(['probe-model']);
    expect((await adapter.detectModelCapabilities?.(options))?.map(model => model.slug)).toEqual(['probe-model']);
  });

  it('uses the supplied HOME when GROK_HOME is absent or blank', async () => {
    writeCache(cache);
    const probeHome = join(home, 'probe home ');
    const grokDir = join(probeHome, '.grok');
    mkdirSync(grokDir, { recursive: true });
    writeFileSync(join(grokDir, 'models_cache.json'), JSON.stringify({
      models: { example: { info: { id: 'home-model' } } },
    }));
    expect(await adapter.detectModels?.({ env: { HOME: probeHome } })).toEqual(['home-model']);
    expect(await adapter.detectModels?.({ env: { HOME: probeHome, GROK_HOME: '  ' } })).toEqual(['home-model']);
  });

  it('falls back to the system home for a blank probe HOME', () => {
    expect(grokHome({ HOME: '  ', GROK_HOME: '  ' })).toBe(join(homedir(), '.grok'));
  });

  it('keeps only visible rows with nonempty string IDs', async () => {
    writeCache({ models: {
      hidden: { info: { id: 'hidden-model', hidden: true } },
      missing: { info: {} },
      numeric: { info: { id: 42 } },
      empty: { info: { id: '' } },
      blank: { info: { id: '  ' } },
      malformed: null,
      alias: { info: { id: 'visible-model', model: 'non-launch-value', hidden: false } },
    } });
    expect(await adapter.detectModels?.()).toEqual(['visible-model']);
  });

  it('keeps string names and recognized efforts in canonical order', async () => {
    writeCache({ models: {
      named: { info: {
        id: 'named', name: 'Example',
        reasoning_efforts: [{ id: 'xhigh' }, { id: 'unknown' }, null, 'medium', { id: 'low' }],
      } },
      unnamed: { info: { id: 'unnamed', name: 42, reasoning_efforts: { id: 'high' } } },
    } });
    expect(await adapter.detectModelCapabilities?.()).toStrictEqual([
      { slug: 'named', displayName: 'Example', reasoningEfforts: ['low', 'xhigh'], serviceTiers: [] },
      { slug: 'unnamed', reasoningEfforts: [], serviceTiers: [] },
    ]);
  });

  it('returns null for a missing cache', async () => {
    expect(await adapter.detectModelCapabilities?.()).toBeNull();
  });

  it('returns null for malformed JSON', async () => {
    writeFileSync(cachePath, '{"models":');
    expect(await adapter.detectModelCapabilities?.()).toBeNull();
  });

  it.each([
    ['null document', null],
    ['missing models', {}],
    ['null models', { models: null }],
    ['non-object models', { models: 'invalid' }],
    ['array models', { models: [{ info: { id: 'valid-row-in-wrong-container' } }] }],
    ['no usable models', { models: { hidden: { info: { id: 'hidden-model', hidden: true } } } }],
  ])('returns null for %s', async (_label, value) => {
    writeCache(value);
    expect(await adapter.detectModelCapabilities?.()).toBeNull();
  });

  it('returns null for a cache path that is a directory', async () => {
    mkdirSync(cachePath);
    expect(await adapter.detectModelCapabilities?.()).toBeNull();
  });

  it.skipIf(process.platform === 'win32')('returns without waiting for a FIFO writer', () => {
    execFileSync('mkfifo', [cachePath]);
    const probe = spawnSyncTsEvalWithRepoImports(`
      import('./src/adapters/cli/grok.js').then(async ({ createGrokAdapter }) => {
        const result = await createGrokAdapter().detectModelCapabilities?.();
        process.exitCode = result === null ? 0 : 1;
      });
    `, { timeout: 5_000 });
    expect(probe.error).toBeUndefined();
    expect(probe.status).toBe(0);
  });

  it.skipIf(process.platform === 'win32')('does not follow a cache symlink', async () => {
    const otherPath = join(home, 'other.json');
    writeFileSync(otherPath, JSON.stringify(cache));
    symlinkSync(otherPath, cachePath);
    expect(await adapter.detectModelCapabilities?.()).toBeNull();
  });

  it('returns null for an oversized but parseable cache', async () => {
    // Use trailing JSON whitespace to exceed the probe budget without adding models.
    const paddingBytes = 8 * 1024 * 1024;
    writeFileSync(cachePath, JSON.stringify(cache) + ' '.repeat(paddingBytes));
    expect(await adapter.detectModelCapabilities?.()).toBeNull();
  });

  it('reconciles every cached model with the launch effort policy and covers the static choices', async () => {
    writeCache(cache);
    const catalog = await adapter.detectModelCapabilities?.();
    const expectedSlugs = Object.keys(cache.models);
    expect(catalog?.map(model => model.slug)).toEqual(expectedSlugs);
    for (const model of catalog ?? []) {
      expect(model.reasoningEfforts).toEqual(grokReasoningEffortsForModel(model.slug));
    }
    for (const slug of CLI_MODEL_CHOICES.grok ?? []) {
      expect(expectedSlugs).toContain(slug);
    }
  });

  it('serves cache-only models and reconciled reasoning efforts as live choices', async () => {
    writeCache({ models: {
      ...cache.models,
      'example-model': { info: { id: 'example-model', reasoning_efforts: commonEfforts } },
    } });
    const response = await buildModelChoicesResponse('grok', {
      resolveExecutable: () => process.execPath,
      runtimeContext: home,
    });
    expect(response.source).toBe('live');
    expect(response.models).toEqual([...Object.keys(cache.models), 'example-model']);
    expect(response.reasoningEffortsByModel).toEqual(Object.fromEntries(
      response.models.map(slug => [slug, grokReasoningEffortsForModel(slug)]),
    ));
  });

  it.each(['replacement', 'deletion'])('does not serve stale models after cache %s within the TTL', async change => {
    writeCache(cache);
    const probeHome = mkdtempSync(join(home, 'probe-'));
    const probePath = join(probeHome, 'models_cache.json');
    const modelCache = (id: string) => JSON.stringify({ models: { example: { info: { id } } } });
    writeFileSync(probePath, modelCache('probe-v1'));
    const options = {
      now: () => 200_000,
      probeEnv: { GROK_HOME: probeHome },
      resolveExecutable: () => process.execPath,
    };
    const first = await buildModelChoicesResponse('grok', options);
    expect(first.source).toBe('live');
    expect(first.models).toEqual(['probe-v1']);

    if (change === 'replacement') {
      const replacement = join(probeHome, 'replacement.json');
      writeFileSync(replacement, modelCache('probe-v2'));
      renameSync(replacement, probePath);
    } else {
      rmSync(probePath);
    }

    const second = await buildModelChoicesResponse('grok', options);
    expect(second.source).toBe(change === 'replacement' ? 'live' : 'static');
    expect(second.models).toEqual(change === 'replacement' ? ['probe-v2'] : Object.keys(cache.models));
  });

  it('falls back to the curated choices when the cache is missing', async () => {
    const response = await buildModelChoicesResponse('grok', {
      resolveExecutable: () => process.execPath,
      runtimeContext: home,
    });
    expect(response.source).toBe('static');
    expect(response.models).toEqual(Object.keys(cache.models));
  });
});
