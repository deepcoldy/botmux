import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { generatePrivateGuidance, readPrivateGuidanceMessages } from '../src/services/codex-app-threads.js';

const executable = process.env.BOTMUX_CONSTRAINED_CODEX;
it.skipIf(!executable)('continues a real native thread privately, without writing to its rollout or contacting a real model', async () => {
  const home = mkdtempSync(join(tmpdir(), 'private-guidance-native-'));
  const session = randomUUID();
  const turn = randomUUID();
  const date = new Date().toISOString();
  const folder = join(home, 'sessions', ...date.slice(0,10).split('-'));
  mkdirSync(folder, { recursive: true });
  const file = join(folder, 'rollout-' + date.slice(0,19).replace(/:/g, '-') + '-' + session + '.jsonl');
  const seed = [
    ['session_meta', { id: session, timestamp: date, cwd: home, originator: 'codex_cli_rs', cli_version: '0.169.0', source: 'cli', model_provider: 'fixture' }],
    ['event_msg', { type: 'task_started', turn_id: turn }],
    ['event_msg', { type: 'user_message', message: 'original user question', images: [], local_images: [], text_elements: [] }],
    ['response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'original user question' }] }],
    ['response_item', { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'original assistant answer' }] }],
    ['event_msg', { type: 'agent_message', message: 'original assistant answer', phase: 'final_answer' }],
    ['event_msg', { type: 'task_complete', turn_id: turn }],
  ].map(([type, payload]) => JSON.stringify({ timestamp: date, type, payload })).join('\n') + '\n';
  writeFileSync(file, seed);
  const requests: string[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    requests.push(Buffer.concat(chunks).toString());
    const item = { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [
      { type: 'output_text', text: '{"answer":"internal reply","draft":"public reply"}', annotations: [] },
    ] };
    const response = { id: 'resp_fixture', status: 'completed', output: [item],
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 0 } } };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of [{ type: 'response.created', response: { id: response.id } },
      { type: 'response.output_item.done', output_index: 0, item }, { type: 'response.completed', response }]) {
      res.write('data: ' + JSON.stringify(event) + '\n\n');
    }
    res.end();
  });
  try {
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as { port: number };
    writeFileSync(join(home, 'config.toml'), [
      'model = "gpt-5.4"', 'model_provider = "fixture"', '[model_providers.fixture]', 'name = "fixture"',
      'base_url = "http://127.0.0.1:' + port + '/v1"', 'wire_api = "responses"', 'requires_openai_auth = false',
    ].join('\n'));
    const conversation = await readPrivateGuidanceMessages({ threadId: session, codexBin: executable,
      env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: home } });
    expect(conversation).toEqual([
      { role: 'user', text: 'original user question' }, { role: 'assistant', text: 'original assistant answer' },
    ]);
    const result = await generatePrivateGuidance({ codexBin: executable, env: { PATH: process.env.PATH,
      HOME: home, CODEX_HOME: home }, timeoutMs: 20000 }, session, 'Operator-only clue');
    expect(result).toEqual({ answer: 'internal reply', draft: 'public reply' });
    expect(requests.join('')).toContain('original user question');
    expect(requests.join('')).toContain('original assistant answer');
    expect(requests.join('')).toContain('Operator-only clue');
    expect(readFileSync(file, 'utf8')).toBe(seed);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
  }
}, 30000);
