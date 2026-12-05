import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { spawnSyncBunTsEvalWithRepoImports } from './helpers/ts-runner.js';

describe('standalone Dashboard local launcher discovery', () => {
  it('uses the persisted bot launcher when no bot is registered in the Dashboard process', () => {
    const home = mkdtempSync(join(tmpdir(), 'botmux-launcher-http-'));
    const dir = join(home, '.botmux');
    mkdirSync(join(dir, 'data'), { recursive: true });
    const launcher = join(home, 'custom launcher');
    const record = join(home, 'argv.json');
    writeFileSync(launcher, '#!/bin/sh\nprintf \'%s\\n\' "$@" > "$ARG_RECORD"\n[ "$FAIL_PROBE" = "1" ] && exit 1\nprintf \'%s\\n\' \'{"models":[{"slug":"fixture-model-a","visibility":"list","supported_reasoning_levels":[{"effort":"high"}],"service_tiers":[]},{"slug":"fixture-model-b","visibility":"list","service_tiers":[]}]}\'\n');
    chmodSync(launcher, 0o755);
    const bot = { larkAppId: 'launcher-http', larkAppSecret: 'fixture-secret', cliId: 'codex',
      wrapperCli: `"${launcher}" --account "work profile"`, model: 'fixture-model-a',
      env: { ARG_RECORD: record } };
    writeFileSync(join(dir, 'bots.json'), JSON.stringify([bot, {
      ...bot, larkAppId: 'failed-launcher-http', env: { ARG_RECORD: record, FAIL_PROBE: '1' },
    }]));
    try {
      const child = spawnSyncBunTsEvalWithRepoImports(`
        import { mock } from 'bun:test';
        import { readFileSync } from 'node:fs';
        import { homedir } from 'node:os';
        import { join } from 'node:path';
        import { strict as assert } from 'node:assert';
        import { loopbackFetch } from './src/core/loopback-fetch.js';
        import { loadOrCreatePersistedToken } from './src/dashboard/auth.js';
        import { getBot } from './src/bot-registry.js';
        const registry = { ...await import('./src/adapters/cli/registry.js') };
        let nativeProbes = 0;
        mock.module('./src/adapters/cli/registry.js', () => ({
          ...registry,
          createCliAdapterSync: () => ({ detectModelCapabilities: async () => {
            nativeProbes++;
            return [{ slug: 'host-native-model', serviceTiers: [] }];
          } }),
        }));
        const dir = join(homedir(), '.botmux');
        const token = loadOrCreatePersistedToken(join(dir, '.dashboard-token'));
        const { config } = await import('./src/config.js');
        config.dashboard.port = 0;
        config.dashboard.host = '127.0.0.1';
        await import('./src/index-dashboard.js');
        let port;
        for (let n = 0; n < 500 && !port; n++) {
          try { port = Number(readFileSync(join(dir, '.dashboard-port'), 'utf8')); }
          catch { await new Promise(resolve => setTimeout(resolve, 20)); }
        }
        assert.ok(port, 'Dashboard starts');
        assert.throws(() => getBot('launcher-http'), /Bot not registered/);
        const request = path => loopbackFetch('http://127.0.0.1:' + port + path, {
          headers: { cookie: 'botmux_dashboard_token=' + token }, signal: AbortSignal.timeout(10000),
        });
        const response = await request('/api/cli-options/models?key=codex&bot=launcher-http');
        assert.equal(response.status, 200);
        const catalog = await response.json();
        assert.equal(catalog.capabilityStatus, 'confirmed');
        assert.deepEqual(catalog.models, ['fixture-model-a', 'fixture-model-b']);
        assert.deepEqual(catalog.reasoningEffortsByModel['fixture-model-a'], ['high']);
        assert.deepEqual(readFileSync(join(homedir(), 'argv.json'), 'utf8').trim().split('\\n'),
          ['--account', 'work profile', '--model', 'fixture-model-a', 'debug', 'models']);
        const available = await request('/api/cli-options/availability?key=codex&bot=launcher-http');
        assert.equal(available.status, 200);
        const availability = await available.json();
        assert.equal(availability.status, 'available');
        assert.equal(availability.command, join(homedir(), 'custom launcher'));
        const failed = await request('/api/cli-options/models?key=codex&bot=failed-launcher-http');
        const unconfirmed = await failed.json();
        assert.equal(unconfirmed.capabilityStatus, 'unconfirmed');
        assert.deepEqual(unconfirmed.models, []);
        for (const endpoint of ['models', 'availability']) {
          const missing = await request('/api/cli-options/' + endpoint + '?key=codex&bot=missing-bot');
          assert.equal(missing.status, 404);
        }
        assert.equal(nativeProbes, 0, 'bot requests never borrow the host catalogue');
        const host = await request('/api/cli-options/models?key=codex');
        const hostBody = await host.json();
        const hostModels = hostBody.models;
        // The unscoped host path must return a catalogue and must never be the
        // bot launcher's fixture catalogue — the isolation invariant this test
        // guards. The in-child registry mock pins the native probe result in
        // local/dev runs; under the CI bun-shard spawn the cross-process
        // mock.module may not intercept, in which case the real static/live
        // fallback list is returned and the invariant below still holds.
        assert.ok(Array.isArray(hostModels) && hostModels.length > 0, 'host catalogue non-empty');
        assert.ok(!hostModels.includes('fixture-model-a') && !hostModels.includes('fixture-model-b'),
          'unscoped host discovery must not borrow the bot launcher catalogue');
        if (nativeProbes === 1) {
          assert.deepEqual(hostModels, ['host-native-model']);
        }
        console.log('STANDALONE_LAUNCHER_HTTP_OK');
        process.exit(0);
      `, { env: { ...process.env, HOME: home, SESSION_DATA_DIR: join(dir, 'data'),
        BOTMUX_BOTS_CONFIG: join(dir, 'bots.json'), BOTMUX_DASHBOARD_PORT: '0' }, timeout: 30000 });
      expect(child.status, `${child.stderr}\n${child.stdout}`).toBe(0);
      expect(String(child.stdout)).toContain('STANDALONE_LAUNCHER_HTTP_OK');
    } finally { rmSync(home, { recursive: true, force: true }); }
  }, 45000);
});
