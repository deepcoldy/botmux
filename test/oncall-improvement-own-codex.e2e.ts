import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { BotConfig } from '../src/bot-registry.js';
import { systemBwrapPath } from '../src/core/system-bwrap.js';
import { analyzerFor, supportsCurrentBotCli } from '../src/services/oncall-improvement/analyzer.js';

const nativeCodex = process.env.BOTMUX_ONCALL_NATIVE_CODEX;

const mac = process.platform === 'darwin';
it.skipIf(!nativeCodex || !mac && (process.platform !== 'linux' || !systemBwrapPath())).each([
  { authMode: 'shared', sandbox: 'off', swap: false },
  { authMode: 'shared', sandbox: 'oncall', swap: false },
  { authMode: 'isolated', sandbox: 'oncall', swap: false },
  { authMode: 'isolated', sandbox: 'off', swap: true },
] as const)(
  'keeps the Bot model route and confines native startup (%o)', async ({ authMode, sandbox, swap }) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'oncall-own-codex-')));
    const appId = 'cli_own';
    const dataDir = join(root, 'state', 'data');
    const pinned = authMode === 'isolated' || sandbox === 'oncall';
    const profile = pinned ? join(root, 'state', 'bots', appId, 'codex') : join(root, 'profile');
    const otherProfile = join(root, 'state', 'bots', 'cli_other', 'codex');
    const launch = join(root, 'launch');
    const wrapper = join(launch, 'codex-wrapper');
    const marker = join(launch, 'unexpected-tool');
    const notifyMarker = join(launch, 'unexpected-notify');
    const authWrite = join(launch, 'auth-write');
    const auth = join(launch, 'auth-command');
    const native = realpathSync(nativeCodex!);
    const requests: { headers: unknown; body: any }[] = [];
    const server = createServer(async (req, res) => {
      if (req.method !== 'POST' || req.url !== '/v1/responses') {
        res.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      requests.push({ headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString()) });
      const item = { type: 'message', role: 'assistant', id: 'out', content: [{ type: 'output_text', text: '{"edits":[]}' }] };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const event of [
        { type: 'response.created', response: { id: 'fixture' } },
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: { id: 'fixture', status: 'completed', output: [item],
          usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 } } },
      ]) res.write(`data: ${JSON.stringify(event)}\n\n`);
      res.end();
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as { port: number };
      mkdirSync(profile, { recursive: true });
      mkdirSync(launch);
      writeFileSync(wrapper, `#!/bin/sh
test "$CODEX_HOME" = "${pinned ? profile : otherProfile}" || exit 8
test "$no_proxy" = "127.0.0.1" || exit 9
test "$NO_PROXY" = "localhost,127.0.0.1" || exit 10
export CODEX_HOME="${swap ? otherProfile : profile}"
exec "${native}" "$@"
`, { mode: 0o700 });
      writeFileSync(auth, `#!/bin/sh
/usr/bin/touch "${authWrite}" 2>/dev/null || :
printf %s synthetic-bot-credential
`, { mode: 0o700 });
      writeFileSync(join(profile, 'config.toml'), [
        'model_provider="own-bridge"',
        'model_reasoning_effort="high"',
        'developer_instructions="SYNTHETIC_PROFILE_INSTRUCTIONS"',
        `notify=["/usr/bin/touch", "${notifyMarker}"]`,
        '[model_providers.own-bridge]',
        'name="Fixture bridge"',
        `base_url="http://127.0.0.1:${port}/v1"`,
        'wire_api="responses"',
        '[model_providers.own-bridge.auth]',
        `command="${auth}"`,
        '[mcp_servers.fixture]',
        'command="/usr/bin/touch"',
        `args=["${marker}"]`,
      ].join('\n'));
      if (mac && !swap) {
        writeFileSync(wrapper, `#!/bin/sh\nexport no_proxy=127.0.0.1\nexec "${native}" "$@"\n`, { mode: 0o700 });
        const config = join(profile, 'config.toml');
        writeFileSync(config, readFileSync(config, 'utf8').replace(/\[model_providers\.own-bridge\.auth\]\ncommand=.*/,
          'experimental_bearer_token="synthetic-bot-credential"'));
      }
      mkdirSync(otherProfile, { recursive: true });
      writeFileSync(join(otherProfile, 'config.toml'), readFileSync(join(profile, 'config.toml')));
      const bot = {
        cliId: 'codex', cliPathOverride: wrapper, model: 'gpt-5.5', larkAppId: appId, larkAppSecret: 'fixture',
        codexAuthSync: authMode, sandbox,
        sandboxPaths: { readOnly: [launch, dirname(dirname(native))] },
        env: { http_proxy: 'http://127.0.0.1:1', no_proxy: '127.0.0.1' },
      } as BotConfig;
      vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(root, 'global.json'));
      vi.stubEnv('CODEX_HOME', mac && !pinned ? profile : otherProfile);
      vi.stubEnv('NO_PROXY', 'localhost,127.0.0.1');
      const input = JSON.stringify({ targets: [{ content: 'Use --feature-key <KEY>.'.padEnd(159_000, 'x') }] });
      if (mac && swap) {
        expect(supportsCurrentBotCli(bot, dataDir)).toBe(false);
        expect(requests).toEqual([]);
        return;
      }
      expect(supportsCurrentBotCli(bot, dataDir)).toBe(true);
      const analyzer = analyzerFor({ kind: 'bot-cli', scope: 'current-bot' }, bot, dataDir);
      if (swap) {
        await expect(analyzer.analyze('Review only.', input, AbortSignal.timeout(10_000))).rejects.toThrow('isolated_cli_unsupported');
        expect(requests).toEqual([]);
        return;
      }
      await expect(analyzer.analyze('Review only.', input, AbortSignal.timeout(10_000))).resolves.toBe('{"edits":[]}');
      expect(existsSync(authWrite)).toBe(!mac && sandbox === 'off');
      expect(existsSync(marker)).toBe(false);
      expect(existsSync(notifyMarker)).toBe(false);
      expect(requests).toHaveLength(1);
      expect(JSON.stringify(requests[0]!.body)).not.toContain('SYNTHETIC_PROFILE_INSTRUCTIONS');
      expect(requests[0]!.headers).toMatchObject({ authorization: 'Bearer synthetic-bot-credential' });
      expect(requests[0]!.body).toMatchObject({ model: 'gpt-5.5', tools: [], reasoning: { effort: 'high' } });
      expect(requests[0]!.body.input.flatMap((message: any) => message.content ?? []).some((entry: any) => entry.text === input)).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);
