import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCodexLaunchReasoningCatalogLoader } from '../src/services/codex-service-tier-catalog.js';
import { resolveCodexLaunchReasoningEffort } from '../src/services/codex-reasoning-effort.js';
import {
  detectTtadkSupportsDefaultModel,
  detectTtadkSupportsDefaultModelSync,
  loadTtadkCodexReasoningCatalog,
  parseTtadkCodeHelpSupportsDefaultModel,
  parseTtadkModelsJson,
  resetTtadkDefaultModelSupportCache,
  ttadkSupportsDefaultModelForWrapperSync,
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

  it('shares cache between sync and async probes and skips sync probes when model is set or unsupported', async () => {
    const syncRunner = vi.fn(() => 'Usage: ttadk code\n  --default-model  Use default model');
    expect(detectTtadkSupportsDefaultModelSync('/opt/shared/ttadk', undefined, syncRunner)).toBe(true);
    const asyncRunner = vi.fn(async () => 'should not be called');
    expect(await detectTtadkSupportsDefaultModel('/opt/shared/ttadk', undefined, asyncRunner)).toBe(true);
    expect(syncRunner).toHaveBeenCalledTimes(1);
    expect(asyncRunner).not.toHaveBeenCalled();

    expect(ttadkSupportsDefaultModelForWrapperSync('ttadk coco', undefined)).toBe(false);
    expect(ttadkSupportsDefaultModelForWrapperSync('ttadk codex', 'explicit-model')).toBe(false);
    expect(ttadkSupportsDefaultModelForWrapperSync('aiden codex', undefined)).toBe(false);
  });
});

describe('TTADK Codex launch reasoning catalog alignment', () => {
  it('loads the TTADK catalog for worker launch validation so advertised efforts survive launch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ttadk-launch-reasoning-'));
    try {
      const fakeTtadk = join(dir, 'ttadk');
      writeFileSync(fakeTtadk, `#!/bin/sh
if [ "$1" = "models" ]; then
  printf '%s\\n' '{"defaultModel":"gateway/new-model","models":[{"id":"gateway/new-model","displayName":"New Gateway Model","supportedReasoningLevels":["high","max"]}]}'
  exit 0
fi
exit 1
`);
      chmodSync(fakeTtadk, 0o755);

      const loaded = await loadTtadkCodexReasoningCatalog({
        wrapperCli: 'ttadk codex',
        env: { PATH: dir },
        bin: fakeTtadk,
      });
      expect(loaded).toEqual([
        { slug: 'gateway/new-model', displayName: 'New Gateway Model', serviceTiers: [], reasoningEfforts: ['high', 'max'] },
      ]);

      const loadCatalog = createCodexLaunchReasoningCatalogLoader({
        cliId: 'codex',
        cliBin: '/nonexistent/codex',
        env: { PATH: dir },
        wrapperCli: 'ttadk codex',
        model: 'gateway/new-model',
      });
      expect(loadCatalog).not.toBeNull();

      expect(await resolveCodexLaunchReasoningEffort({
        cliId: 'codex',
        model: 'gateway/new-model',
        effort: 'max',
        loadCatalog,
      })).toEqual({ effort: 'max' });

      expect(await resolveCodexLaunchReasoningEffort({
        cliId: 'codex',
        model: 'gateway/new-model',
        effort: 'ultra',
        loadCatalog,
      })).toEqual({
        dropped: { effort: 'ultra', supported: ['high', 'max'], catalog: true },
      });

      // Profiles and remote backends keep null loader.
      expect(createCodexLaunchReasoningCatalogLoader({
        cliId: 'codex',
        cliBin: '/nonexistent/codex',
        env: { PATH: dir },
        wrapperCli: 'ttadk codex',
        codexProfile: 'work',
      })).toBeNull();
      expect(createCodexLaunchReasoningCatalogLoader({
        cliId: 'codex',
        cliBin: '/nonexistent/codex',
        env: { PATH: dir },
        wrapperCli: 'ttadk codex',
        remoteBackend: true,
      })).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
