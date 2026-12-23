import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { BotState } from '../src/bot-registry.js';
import { classifyListenerMessage, closeListenerPreflightPools } from '../src/services/message-listener-preflight.js';
import * as lark from '../src/im/lark/client.js';
import * as registry from '../src/adapters/cli/registry.js';

// Opt-in native App Server with a local Responses endpoint and a synthetic image.
const binary = process.env.BOTMUX_PREFLIGHT_CODEX;
it.skipIf(!binary)('sends the image and policy only to the selected provider', async () => {
  const root = mkdtempSync(join(tmpdir(), 'listener-profile-'));
  const home = join(root, 'codex');
  const requests: { authorized: boolean; body: any }[] = [];
  const server = createServer(async (req, res) => {
    if (req.url !== '/v1/responses' || req.method !== 'POST') return res.writeHead(404).end();
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ authorized: req.headers.authorization === 'Bearer fixture-key', body: JSON.parse(Buffer.concat(chunks).toString()) });
    const item = { type: 'message', role: 'assistant', id: 'out', content: [{ type: 'output_text', text: '{"decision":"allow"}' }] };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of [
      { type: 'response.created', response: { id: 'fixture' } },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: 'fixture', status: 'completed', output: [item],
        usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 } } },
    ]) res.write(`data: ${JSON.stringify(event)}\n\n`);
    res.end();
  });
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as { port: number };
    mkdirSync(home);
    vi.stubEnv('CODEX_HOME', home);
    vi.stubEnv('BOTMUX_SANDBOX', '0');
    vi.spyOn(registry, 'resolveCommand').mockReturnValue(binary!);
    vi.spyOn(lark, 'downloadMessageResource').mockImplementation(async (_app, _msg, _key, _kind, path) => {
      writeFileSync(path, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAABHNCSVQICAgIfAhkiAAAAAFzUkdCAK7OHOkAAACYSURBVHic7dBBEcAgAMAwQClSUM6QkccaBb3Os+83fmzpAK0BOkBrgA7QGqADtAboAK0BOkBrgA7QGqADtAboAK0BOkBrgA7QGqADtAboAK0BOkBrgA7QGqADtAboAK0BOkBrgA7QGqADtAboAK0BOkBrgA7QGqADtAboAK0BOkBrgA7QGqADtAboAK0BOkBrgA7QGqADtAdLAgNdUY6IpgAAAABJRU5ErkJggg==', 'base64'));
    });
    writeFileSync(join(home, 'selected.config.toml'), `
model = "gpt-5.5"
model_provider = "fixture"
model_reasoning_effort = "high"
[model_providers.fixture]
name = "fixture"
base_url = "http://127.0.0.1:${port}/v1"
wire_api = "responses"
experimental_bearer_token = "fixture-key"
supports_websockets = false
`);
    const bot = { config: { cliId: 'codex', larkAppId: 'cli_fixture', codexProfile: 'selected' } } as BotState;
    const result = await classifyListenerMessage(bot, 'oc_test', {
      messageId: 'om_test', messageType: 'image', rawContent: '{"image_key":"image_fixture"}',
      config: { enabled: true, prompt: 'Screen the sample image.' },
    });
    expect(result.decision).toBe('allow');
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ authorized: true, body: { model: 'gpt-5.5', reasoning: { effort: 'high' } } });
    expect(JSON.stringify(requests[0].body.input)).toContain('Screen the sample image.');
    expect(JSON.stringify(requests[0].body.input)).toContain('data:image/png;base64,');
  } finally {
    closeListenerPreflightPools(true);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    server.closeAllConnections();
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
