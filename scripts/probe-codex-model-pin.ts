/** Real Codex app-server + local Responses fixture; no account credentials needed.
 * Run: bun scripts/fenced-run.ts -- bun scripts/probe-codex-model-pin.ts <codex-bin>
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CodexRpcEngine, type CodexRpcTurnTerminal } from '../src/codex-rpc-engine.js';

if (process.env.BOTMUX_FENCED_RUN !== '1') throw new Error('Run through scripts/fenced-run.ts');
const cliBin = process.argv[2];
if (!cliBin) throw new Error('Pass an absolute Codex executable path');
const requests: Array<{ model: string; effort: string; prompt: string }> = [];
const server = createServer(async (req, res) => {
  if (req.method !== 'POST' || !req.url?.endsWith('/responses')) { res.writeHead(404).end(); return; }
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  requests.push({ model: body.model, effort: body.reasoning?.effort, prompt: JSON.stringify(body.input) });
  const text = 'PIN_PROBE_OK';
  const item = { id: `msg_${requests.length}`, type: 'message', status: 'completed', role: 'assistant',
    content: [{ type: 'output_text', text, annotations: [] }] };
  const base = { id: `resp_${requests.length}`, object: 'response', model: body.model, created_at: Math.floor(Date.now() / 1000) };
  const events = [
    { type: 'response.created', response: { ...base, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress' } },
    { type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: text },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { ...base, status: 'completed', output: [item], usage: {
      input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5,
      output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 15,
    } } },
  ];
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const event of events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  res.end();
});
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
const port = (server.address() as { port: number }).port;
const codexHome = join(homedir(), 'codex-model-pin-native');
const cwd = join(homedir(), 'workspace');
mkdirSync(codexHome, { recursive: true }); mkdirSync(cwd, { recursive: true });
writeFileSync(join(codexHome, 'config.toml'), `model_provider = "pin_probe"
model = "gpt-6.1-sol"
model_reasoning_effort = "low"
[model_providers.pin_probe]
name = "Local model pin probe"
base_url = "http://127.0.0.1:${port}/v1"
wire_api = "responses"
env_key = "BOTMUX_NATIVE_PROBE_KEY"
requires_openai_auth = false
supports_websockets = false
`);
let terminal: ((result: CodexRpcTurnTerminal) => void) | undefined;
let engine: CodexRpcEngine | undefined;
const logs: string[] = [];
const makeEngine = () => new CodexRpcEngine({
  cliBin, cwd, model: 'gpt-6.1-sol', reasoningEffort: 'low',
  sessionId: `native-pin-probe-${requests.length}`,
  env: { ...process.env, CODEX_HOME: codexHome, BOTMUX_NATIVE_PROBE_KEY: 'local-test-only' },
  log: message => logs.push(message), onTurnTerminal: result => terminal?.(result),
});
const turn = async (index: number) => {
  let timer: ReturnType<typeof setTimeout>;
  const completed = new Promise<CodexRpcTurnTerminal>((resolve, reject) => {
    terminal = resolve;
    timer = setTimeout(() => reject(new Error('Native turn did not complete')), 30_000);
  });
  try {
    await engine!.sendTurn(`Reply PIN_PROBE_OK for test ${index}; use no tools.`, { turnId: `probe-${index}` });
    const result = await completed;
    assert.equal(result.status, 'completed');
  } finally { clearTimeout(timer!); terminal = undefined; }
};
try {
  engine = makeEngine(); await engine.start();
  const thread = await engine.startThread();
  await turn(0); await engine.stopAndWait();
  const choices = [['gpt-6.1-terra', 'high'], ['gpt-6.1-sol', 'medium'], ['gpt-6.1-terra', 'xhigh']] as const;
  for (let index = 0; index < choices.length; index++) {
    const [model, reasoningEffort] = choices[index];
    engine = makeEngine(); await engine.start();
    assert.equal(await engine.resumeThread(thread, { model, reasoningEffort, setAt: String(index) }), thread);
    await turn(index + 1);
    assert.deepEqual({ model: requests.at(-1)!.model, effort: requests.at(-1)!.effort }, { model, effort: reasoningEffort });
    await engine.stopAndWait();
  }
  engine = makeEngine(); await engine.start();
  assert.equal(await engine.resumeThread(thread), thread);
  await turn(4);
  assert.deepEqual({ model: requests.at(-1)!.model, effort: requests.at(-1)!.effort }, { model: 'gpt-6.1-terra', effort: 'xhigh' });
  assert.equal(requests.length, 5);
  assert.ok(requests.at(-1)!.prompt.includes('test 0'), 'Resume must preserve earlier conversation history');
  console.log(JSON.stringify({ ok: true, cliBin, sameThread: true, consecutiveSwitches: 3, completedTurns: requests.length,
    ordinaryResumePreservesModelAndEffort: true, historyPreserved: true,
    requests: requests.map(({ model, effort }) => ({ model, effort })) }, null, 2));
} catch (error) {
  console.error(logs.slice(-20).join('\n'));
  throw error;
} finally {
  await engine?.stopAndWait();
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}
