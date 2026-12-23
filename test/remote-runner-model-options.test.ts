import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseDebugModelCapabilitiesJson } from '../src/adapters/cli/model-catalog-json.js';
import {
  REMOTE_RUNNER_MODEL_CATALOG_ENV,
  buildModelChoicesResponse,
  readRemoteRunnerModelCatalog,
} from '../src/services/model-catalog.js';
import {
  formatClearedRemoteRunnerOptions,
  unsupportedRemoteRunnerModelOptions,
} from '../src/services/remote-runner-model-options.js';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  delete process.env[REMOTE_RUNNER_MODEL_CATALOG_ENV];
});

const SAMPLE_CATALOG_JSON = JSON.stringify({
  models: [
    {
      slug: 'model-alpha',
      visibility: 'list',
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'ultra' }],
      business_metadata: {
        variants: {
          standard_key: 'alpha-std',
          standard_supported_reasoning_levels: ['low', 'medium', 'high', 'ultra'],
          max_key: 'alpha-max',
          max_supported_reasoning_levels: ['low', 'medium', 'high'],
        },
      },
    },
    {
      slug: 'model-lite',
      visibility: 'list',
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }],
      business_metadata: {
        variants: {
          standard_key: 'lite-std',
          standard_supported_reasoning_levels: ['low', 'medium'],
        },
      },
    },
  ],
});

describe('remote-runner model catalog & options validation', () => {
  it('parses per-variant reasoning efforts and detects unsupported options when switching models or variants', () => {
    const catalog = parseDebugModelCapabilitiesJson(SAMPLE_CATALOG_JSON);
    expect(catalog).toHaveLength(2);
    expect(catalog[0]?.backendVariants).toEqual({
      standard: { reasoningEfforts: ['low', 'medium', 'high', 'ultra'] },
      max: { reasoningEfforts: ['low', 'medium', 'high'] },
    });

    // Switching from model-alpha (max + ultra) to model-lite clears both unsupported fields.
    const clearedOnModelSwitch = unsupportedRemoteRunnerModelOptions(
      'model-lite',
      { modelBackendVariant: 'max', reasoningEffort: 'high' },
      catalog,
    );
    expect(clearedOnModelSwitch).toEqual({
      modelBackendVariant: 'max',
      reasoningEffort: 'high',
    });
    expect(formatClearedRemoteRunnerOptions(clearedOnModelSwitch)).toBe(
      'modelBackendVariant=max、reasoningEffort=high',
    );

    // Switching model-alpha to max variant clears ultra (standard-only).
    expect(unsupportedRemoteRunnerModelOptions(
      'model-alpha',
      { modelBackendVariant: 'max', reasoningEffort: 'ultra' },
      catalog,
    )).toEqual({ reasoningEffort: 'ultra' });

    // Supported combination passes cleanly.
    expect(unsupportedRemoteRunnerModelOptions(
      'model-alpha',
      { modelBackendVariant: 'max', reasoningEffort: 'high' },
      catalog,
    )).toEqual({});

    // Unlisted custom models or missing catalogs fail open.
    expect(unsupportedRemoteRunnerModelOptions(
      'custom-unlisted-model',
      { modelBackendVariant: 'max', reasoningEffort: 'ultra' },
      catalog,
    )).toEqual({});
    expect(unsupportedRemoteRunnerModelOptions(
      'model-lite',
      { modelBackendVariant: 'max', reasoningEffort: 'ultra' },
      null,
    )).toEqual({});
    expect(formatClearedRemoteRunnerOptions({})).toBeUndefined();
  });

  it('loads the Remote Runner catalog from BOTMUX_REMOTE_RUNNER_MODEL_CATALOG and exposes backendVariantsByModel', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-remote-catalog-'));
    dirs.push(dir);
    const catalogPath = join(dir, 'models.json');
    writeFileSync(catalogPath, SAMPLE_CATALOG_JSON, 'utf8');

    expect(readRemoteRunnerModelCatalog({ [REMOTE_RUNNER_MODEL_CATALOG_ENV]: catalogPath })).toHaveLength(2);
    expect(readRemoteRunnerModelCatalog({ [REMOTE_RUNNER_MODEL_CATALOG_ENV]: join(dir, 'missing.json') })).toBeNull();

    process.env[REMOTE_RUNNER_MODEL_CATALOG_ENV] = catalogPath;
    const response = await buildModelChoicesResponse('remote-runner', { now: () => 1234 });
    expect(response.source).toBe('live');
    expect(response.models).toEqual(['model-alpha', 'model-lite']);
    expect(response.backendVariantsByModel).toEqual({
      'model-alpha': {
        standard: ['low', 'medium', 'high', 'ultra'],
        max: ['low', 'medium', 'high'],
      },
      'model-lite': {
        standard: ['low', 'medium'],
      },
    });
  });
});
