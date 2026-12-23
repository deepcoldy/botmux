import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cliModelSupportsReasoningEffort, resolveCodexLaunchReasoningEffort } from '../src/services/codex-reasoning-effort.js';
import {
  detectTtadkCodexCapabilities,
  detectTtadkSupportsDefaultModel,
  parseTtadkCodeHelpSupportsDefaultModel,
  parseTtadkModelsJson,
  probeTtadkDefaultModelFlag,
  resetTtadkDefaultModelSupportCache,
  ttadkToolForWrapper,
} from '../src/services/ttadk-model-catalog.js';

describe('ttadkToolForWrapper', () => {
  it.each([
    ['ttadk claude', 'claude'],
    ['ttadk codex', 'codex'],
    ['ttadk opencode', 'opencode'],
    ['ttadk cursor-cli', 'cursor-cli'],
    ['/opt/bin/ttadk codex', 'codex'],
    ['ttadk coco', null],
    ['ttadk', null],
    ['aiden codex', null],
    [undefined, null],
  ])('maps %s to %s', (wrapper, tool) => {
    expect(ttadkToolForWrapper(wrapper)).toBe(tool);
  });
});

describe('parseTtadkModelsJson', () => {
  const entries = [
    { id: 'first-model', displayName: 'First Model' },
    {
      id: ' gateway-model ',
      displayName: ' Gateway Model ',
      supportedReasoningLevels: ['low', ' high ', 'high', '', ' ', 3, null],
    },
    { id: 'gateway-model', displayName: 'Duplicate' },
    null,
    { id: 42 },
    { id: ' ' },
    { id: 'second-model', displayName: 'second-model' },
  ];

  it('deduplicates IDs and efforts, preserves first valid labels, and honors an explicit defaultModel', () => {
    expect(parseTtadkModelsJson(JSON.stringify({ models: entries, defaultModel: ' gateway-model ' })))
      .toEqual({
        models: ['first-model', 'gateway-model', 'second-model'],
        defaultModel: 'gateway-model',
        modelCapabilities: [
          { slug: 'first-model', displayName: 'First Model', serviceTiers: [] },
          { slug: 'gateway-model', displayName: 'Gateway Model', serviceTiers: [], reasoningEfforts: ['low', 'high'] },
          { slug: 'second-model', serviceTiers: [] },
        ],
      });
  });

  it.each([undefined, 'not-authorized', 42])('defaults to the first catalog model when the explicit default is %s', defaultModel => {
    expect(parseTtadkModelsJson(JSON.stringify({ models: entries, defaultModel }))?.defaultModel)
      .toBe('first-model');
  });

  it.each([
    '{malformed',
    'null',
    '42',
    '{"models":{}}',
    '{"models":[]}',
    '{"models":[null,{"id":" "}]}',
    '{"error":{"code":"UNAUTHENTICATED"}}',
  ])('rejects %s', stdout => {
    expect(parseTtadkModelsJson(stdout)).toBeNull();
  });
});

describe('detectTtadkCodexCapabilities', () => {
  it('uses the exact wrapper binary and environment and ignores non-TTADK/non-Codex wrappers', async () => {
    const env = { PATH: '/gateway/bin', TTADK_CATALOG_TEST: 'bot-env' };
    const modelCapabilities = [{ slug: 'gateway/new-model', serviceTiers: [], reasoningEfforts: ['high', 'max'] }];
    const detector = vi.fn(async () => ({ models: ['gateway/new-model'], modelCapabilities }));

    await expect(detectTtadkCodexCapabilities('/opt/ttadk/bin/ttadk codex', env, detector))
      .resolves.toEqual(modelCapabilities);
    expect(detector).toHaveBeenCalledExactlyOnceWith('codex', env, '/opt/ttadk/bin/ttadk');

    await expect(detectTtadkCodexCapabilities('aiden x codex', env, detector)).resolves.toBeNull();
    await expect(detectTtadkCodexCapabilities('ttadk claude', env, detector)).resolves.toBeNull();
    expect(detector).toHaveBeenCalledTimes(1);
  });

  it('lets an advertised catalog-only level pass the same save and launch judgments', async () => {
    const modelCapabilities = [{ slug: 'gateway/new-model', serviceTiers: [], reasoningEfforts: ['high', 'max'] }];
    const detector = vi.fn(async () => ({ models: ['gateway/new-model'], modelCapabilities }));
    const catalog = await detectTtadkCodexCapabilities('ttadk codex', undefined, detector);

    expect(cliModelSupportsReasoningEffort('codex', 'gateway/new-model', 'max', catalog)).toBe(true);
    await expect(resolveCodexLaunchReasoningEffort({
      cliId: 'codex', model: 'gateway/new-model', effort: 'max',
      loadCatalog: async () => catalog,
    })).resolves.toEqual({ effort: 'max' });
  });
});

describe('probeTtadkDefaultModelFlag', () => {
  it('probes only model-less managed TTADK wrappers, using their own binary and environment', async () => {
    const env = { PATH: '/gateway/bin', TTADK_ADVERSARIAL_HOST_SECRET: 'must-not-reach-help' };
    const probe = vi.fn(async () => true);

    await expect(probeTtadkDefaultModelFlag('/opt/ttadk claude', '', env, probe)).resolves.toBe(true);
    expect(probe).toHaveBeenCalledExactlyOnceWith('/opt/ttadk', { PATH: '/gateway/bin' });

    await expect(probeTtadkDefaultModelFlag('ttadk claude', 'explicit-model', env, probe)).resolves.toBe(false);
    await expect(probeTtadkDefaultModelFlag('ttadk coco', '', env, probe)).resolves.toBe(false);
    await expect(probeTtadkDefaultModelFlag('aiden x claude', '', env, probe)).resolves.toBe(false);
    expect(probe).toHaveBeenCalledTimes(1);
  });
});

describe('parseTtadkCodeHelpSupportsDefaultModel & detectTtadkSupportsDefaultModel', () => {
  afterEach(resetTtadkDefaultModelSupportCache);

  it('recognizes --default-model in `ttadk code --help` output', () => {
    expect(parseTtadkCodeHelpSupportsDefaultModel('  --default-model  Start with the gateway default model')).toBe(true);
    expect(parseTtadkCodeHelpSupportsDefaultModel('  -m, --model <model>  Model ID')).toBe(false);
  });

  it('does not mistake a same-prefix option such as --default-model-extra for the flag', () => {
    expect(parseTtadkCodeHelpSupportsDefaultModel('  --default-model-extra <id>  Extra selector')).toBe(false);
    expect(parseTtadkCodeHelpSupportsDefaultModel('  --default-model=<id>  Inline form')).toBe(true);
  });

  it('caches probe results per binary and fails soft to false on error', async () => {
    const okRunner = vi.fn(async () => 'Usage: ttadk code\n  --default-model  Use default model');
    expect(await detectTtadkSupportsDefaultModel('/opt/new/ttadk', undefined, okRunner)).toBe(true);
    expect(await detectTtadkSupportsDefaultModel('/opt/new/ttadk', undefined, okRunner)).toBe(true);
    expect(okRunner).toHaveBeenCalledTimes(1);

    const oldRunner = vi.fn(async () => 'Usage: ttadk code\n  -m, --model <model>');
    expect(await detectTtadkSupportsDefaultModel('/opt/old/ttadk', undefined, oldRunner)).toBe(false);
    expect(await detectTtadkSupportsDefaultModel('/opt/old/ttadk', undefined, oldRunner)).toBe(false);
    expect(oldRunner).toHaveBeenCalledTimes(1);

    const failRunner = vi.fn(async () => { throw new Error('ENOENT'); });
    expect(await detectTtadkSupportsDefaultModel('/opt/missing/ttadk', undefined, failRunner)).toBe(false);
  });

  it('re-keys a bare command cache when the binary selected by PATH is replaced', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ttadk-binary-identity-'));
    try {
      const bin = join(dir, 'ttadk');
      writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
      let help = '  --default-model  Use gateway default';
      const runner = vi.fn(async () => help);
      expect(await detectTtadkSupportsDefaultModel('ttadk', { PATH: dir }, runner)).toBe(true);

      // Same command name and PATH, different binary contents/size.
      writeFileSync(bin, '#!/bin/sh\n# an older binary with a different size\nexit 0\n');
      help = '  -m, --model <model>  Model ID';
      expect(await detectTtadkSupportsDefaultModel('ttadk', { PATH: dir }, runner)).toBe(false);
      expect(runner).toHaveBeenCalledTimes(2);
      expect(runner.mock.calls.every(call => call[0] === bin)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
