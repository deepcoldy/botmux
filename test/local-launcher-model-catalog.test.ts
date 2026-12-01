import './helpers/require-fenced-data-dir.js';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { modelCatalogProbeContext } from '../src/dashboard/model-catalog-request.js';
import { buildModelChoicesResponse } from '../src/services/model-catalog.js';
import { loadCodexServiceTierCatalog } from '../src/services/codex-service-tier-catalog.js';
import type { BotConfig } from '../src/bot-registry.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe('configured local launcher catalogue', () => {
  it('reads model, reasoning and tier metadata through the exact launcher argv and env', async () => {
    const root = mkdtempSync(join(tmpdir(), 'local model catalogue ')); roots.push(root);
    const bin = join(root, 'custom launcher');
    const record = join(root, 'arguments.txt');
    const catalog = join(root, 'catalog.json');
    writeFileSync(bin, '#!/bin/sh\nprintf \'%s\\n\' "$@" > "$ARG_RECORD"\nprintf \'[launcher ready]\\n\'\ncat "$CATALOG_FILE"\n');
    chmodSync(bin, 0o755);
    writeFileSync(catalog, JSON.stringify({ models: [
      { slug: 'custom-model-a', visibility: 'list', supported_reasoning_levels: [{ effort: 'high' }], service_tiers: [{ id: 'priority' }] },
      { slug: 'custom-model-b', visibility: 'list', supported_reasoning_levels: [{ effort: 'medium' }], service_tiers: [] },
    ] }));
    const bot = { larkAppId: 'catalog-fixture', cliId: 'codex', model: 'custom-model-a', wrapperCli: `"${bin}" --account "work profile"`,
      env: { PATH: '/usr/bin:/bin', ARG_RECORD: record, CATALOG_FILE: catalog } } as BotConfig;
    const ctx = modelCatalogProbeContext('codex', bot, { NATIVE_ONLY: 'not-used' });
    expect(ctx).toMatchObject({ canProbe: true, runtimeExecutable: bin, requireRuntimeCatalog: true });
    const response = await buildModelChoicesResponse('codex', {
      ...ctx,
      capabilitiesDetector: () => loadCodexServiceTierCatalog({ cliBin: ctx.runtimeExecutable!, env: ctx.probeEnv, wrapperCli: ctx.wrapperCli, model: ctx.model }),
      adapterFactory: () => { throw new Error('native adapter must not run'); },
    });
    expect(response).toMatchObject({ source: 'live', capabilityStatus: 'confirmed', models: ['custom-model-a', 'custom-model-b'],
      reasoningEffortsByModel: { 'custom-model-a': ['high'], 'custom-model-b': ['medium'] },
      modelCapabilities: [{ slug: 'custom-model-a', serviceTiers: ['priority'] }, { slug: 'custom-model-b', serviceTiers: [] }] });
    expect(readFileSync(record, 'utf8').trim().split('\n')).toEqual(['--account', 'work profile', '--model', 'custom-model-a', 'debug', 'models']);
  });

  it('reports a failed custom probe as unconfirmed without native model guesses', async () => {
    const result = await buildModelChoicesResponse('codex', { runtimeContext: 'unavailable-launcher', requireRuntimeCatalog: true,
      capabilitiesDetector: async () => null, adapterFactory: () => { throw new Error('no native fallback'); } });
    expect(result).toMatchObject({ models: [], source: 'static', capabilityStatus: 'unconfirmed' });
    expect(result).not.toHaveProperty('modelCapabilities');
    expect(result).not.toHaveProperty('reasoningEffortsByModel');
  });
});
