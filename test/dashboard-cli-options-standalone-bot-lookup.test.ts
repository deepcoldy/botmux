/**
 * Standalone Dashboard (`/api/cli-options/models` & `/api/cli-options/availability`)
 * end-to-end regression test.
 *
 * In the supervised multi-process architecture, `index-dashboard.ts` runs in its
 * own process whose in-memory `bot-registry` is empty (`getBot(appId)` throws).
 * These routes must still resolve `?bot=<appId>` from persisted `bots.json` so
 * per-bot `env` / `cliPathOverride` / sandbox isolation apply, and probes without
 * `?bot=` must still honor host env + global `sessionEnv`.
 */
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { spawnSyncTsEvalWithRepoImports } from './helpers/ts-runner.js';

describe('Standalone Dashboard /api/cli-options/* bot lookup', () => {
  it('resolves persisted bot config, enforces sandbox fail-closed, and applies global sessionEnv', () => {
    const home = mkdtempSync(join(tmpdir(), 'botmux-standalone-cli-opt-'));
    const dir = join(home, '.botmux');
    const claudeCacheDir = join(home, '.claude', 'cache', 'model-catalog');
    const binDir = join(home, 'custom-bin');
    const customClaudeBin = join(binDir, 'custom-claude-probe-bin');
    mkdirSync(join(dir, 'data'), { recursive: true });
    mkdirSync(claudeCacheDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    writeFileSync(customClaudeBin, '#!/bin/sh\nexit 0\n');
    chmodSync(customClaudeBin, 0o755);
    writeFileSync(join(claudeCacheDir, 'published-host.json'), JSON.stringify({
      schema_version: 1,
      version: 1,
      surfaces: {
        cc: {
          model_selector_config: [
            { id: 'cc', models: [{ id: 'host-official-only', name: 'host-official-only', section: 'main' }] },
          ],
        },
      },
    }));

    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    for (const key of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CONFIG_DIR', 'BOTMUX_SANDBOX']) {
      delete childEnv[key];
    }
    // The fake upstream gateways are loopback-only. The self-hosted CI runner
    // exports a corporate HTTP(S) proxy; Bun's fetch honors proxy env (unlike
    // Node's global fetch), so without isolation the dashboard's live catalogue
    // probe would send the 127.0.0.1 request through the proxy and fall back to
    // static (observed as bun-test shard failure on cn3-slot-3). The child needs
    // no external network in this test: strip proxy vars and pin loopback bypass.
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
      delete childEnv[key];
    }
    childEnv.NO_PROXY = '127.0.0.1,localhost,::1';
    childEnv.no_proxy = '127.0.0.1,localhost,::1';
    childEnv.HOME = home;
    childEnv.SESSION_DATA_DIR = join(dir, 'data');
    childEnv.BOTMUX_BOTS_CONFIG = join(dir, 'bots.json');
    childEnv.BOTMUX_GLOBAL_CONFIG_FILE = join(dir, 'config.json');
    childEnv.BOTMUX_DASHBOARD_PORT = '0';

    try {
      const child = spawnSyncTsEvalWithRepoImports(`
        import { createServer } from 'node:http';
        import { readFileSync, writeFileSync } from 'node:fs';
        import { homedir } from 'node:os';
        import { join } from 'node:path';
        import { loopbackFetch } from './src/core/loopback-fetch.js';
        import { loadOrCreatePersistedToken } from './src/dashboard/auth.js';

        const gateway = createServer((req, res) => {
          if (req.url === '/bot/v1/models') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ data: [{ id: 'gateway-bot/gemini-4-neon' }] }));
            return;
          }
          if (req.url === '/global/v1/models') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ data: [{ id: 'gateway-global/gemini-4-argon' }] }));
            return;
          }
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end('{}');
        });
        await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
        const gwPort = gateway.address().port;

        // M5 diagnostic: exercise Bun's global fetch to the loopback fake
        // gateway with the same request shape as detectModelsViaEndpoint, so a
        // CI-only bun runner networking/proxy issue is visible in RESULT_JSON.
        let directProbe;
        try {
          const pr = await fetch('http://127.0.0.1:' + gwPort + '/bot/v1/models', {
            method: 'GET',
            redirect: 'error',
            headers: {
              authorization: 'Bearer fake-bot-token',
              'x-api-key': 'fake-bot-token',
              'anthropic-version': '2023-06-01',
              accept: 'application/json',
            },
            signal: AbortSignal.timeout(5000),
          });
          directProbe = { ok: pr.ok, status: pr.status, body: await pr.json().catch(() => null) };
        } catch (e) {
          directProbe = {
            ok: false,
            error: String((e && e.message) ? e.message : e),
            cause: String((e && e.cause && (e.cause.message || e.cause.code || e.cause)) || ''),
          };
        }
        const dir = join(homedir(), '.botmux');

        writeFileSync(join(dir, 'config.json'), JSON.stringify({
          sessionEnv: {
            set: {
              ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + gwPort + '/global',
              ANTHROPIC_AUTH_TOKEN: 'fake-global-token',
            },
          },
        }));
        writeFileSync(join(dir, 'bots.json'), JSON.stringify([
          {
            larkAppId: 'cli_gateway_bot',
            larkAppSecret: 'fake-secret',
            cliId: 'claude-code',
            env: {
              ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + gwPort + '/bot',
              ANTHROPIC_AUTH_TOKEN: 'fake-bot-token',
            },
          },
          {
            larkAppId: 'cli_sandbox_bot',
            larkAppSecret: 'fake-secret',
            cliId: 'claude-code',
            sandbox: true,
          },
          {
            larkAppId: 'cli_custom_bin_bot',
            larkAppSecret: 'fake-secret',
            cliId: 'claude-code',
            cliPathOverride: ${JSON.stringify(customClaudeBin)},
          },
        ]));

        const token = loadOrCreatePersistedToken(join(dir, '.dashboard-token'));
        await import('./src/index-dashboard.js');
        let port;
        for (let n = 0; n < 500 && !port; n++) {
          try { port = Number(readFileSync(join(dir, '.dashboard-port'), 'utf8')); }
          catch { await new Promise(resolve => setTimeout(resolve, 20)); }
        }
        if (!port) throw new Error('dashboard_not_started');

        const getJson = async (path) => {
          const res = await loopbackFetch('http://127.0.0.1:' + port + path, {
            headers: { cookie: 'botmux_dashboard_token=' + token },
            signal: AbortSignal.timeout(5000),
          });
          return { status: res.status, body: await res.json() };
        };

        const botModels = await getJson('/api/cli-options/models?key=claude-code&bot=cli_gateway_bot');
        const sandboxModels = await getJson('/api/cli-options/models?key=claude-code&bot=cli_sandbox_bot');
        const unknownModels = await getJson('/api/cli-options/models?key=claude-code&bot=cli_missing_bot');
        const globalModels = await getJson('/api/cli-options/models?key=claude-code');
        const avail = await getJson('/api/cli-options/availability?key=claude-code&bot=cli_custom_bin_bot');

        gateway.close();
        console.log('RESULT_JSON:' + JSON.stringify({
          directProbe,
          botModels,
          sandboxModels,
          unknownModels,
          globalModels,
          avail,
        }));
        process.exit(0);
      `, { env: childEnv, timeout: 30000 });

      const stdout = typeof child.stdout === 'string' ? child.stdout : Buffer.from(child.stdout ?? []).toString('utf8');
      const stderr = typeof child.stderr === 'string' ? child.stderr : Buffer.from(child.stderr ?? []).toString('utf8');
      expect(child.status, `${stderr}\n${stdout}`).toBe(0);
      const marker = stdout.split('\n').find(line => line.startsWith('RESULT_JSON:'));
      expect(marker, stdout).toBeDefined();
      const result = JSON.parse(marker!.slice('RESULT_JSON:'.length));

      // M5 diagnostic gate: the child's own Bun fetch to the loopback gateway
      // must succeed; if CI bun fails here the message carries the exact error.
      expect(result.directProbe?.ok, `directProbe=${JSON.stringify(result.directProbe)} childStderr=${stderr.slice(-2000)}`).toBe(true);

      expect(result.botModels.status).toBe(200);
      expect(result.botModels.body.source, `botModels=${JSON.stringify(result.botModels)} childStderr=${stderr.slice(-2000)}`).toBe('live');
      expect(result.botModels.body.models).toEqual(['gateway-bot/gemini-4-neon']);

      expect(result.sandboxModels.status).toBe(200);
      expect(result.sandboxModels.body.source).toBe('static');
      expect(result.sandboxModels.body.models).not.toContain('host-official-only');
      expect(result.sandboxModels.body.models).not.toContain('gateway-global/gemini-4-argon');

      // #4518 契约：显式 ?bot= 解析不到时路由直接 404 bot_not_found（不再回退
      // 宿主静态目录）；隔离守卫由「解析器 + 404」在 HTTP 层闭环。
      expect(result.unknownModels.status).toBe(404);
      expect(result.unknownModels.body).toEqual({ ok: false, error: 'bot_not_found' });

      expect(result.globalModels.status).toBe(200);
      expect(result.globalModels.body.source).toBe('live');
      expect(result.globalModels.body.models).toEqual(['gateway-global/gemini-4-argon']);

      expect(result.avail.status).toBe(200);
      expect(result.avail.body).toEqual({ status: 'available', command: customClaudeBin });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 45000);
});
