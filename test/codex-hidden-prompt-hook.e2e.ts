/** Real Codex UserPromptSubmit / app-server additionalContext probes.
 * Opt in with BOTMUX_TEST_REAL_CODEX_BIN=/path/to/codex. All inference is served
 * by an isolated localhost fixture; no account, external provider or host home is
 * read. The TUI assertion uses node-pty because composer visibility is a PTY fact.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import * as pty from '../src/utils/pty.js';
import { botmuxShellCommand } from '../src/adapters/hook-command.js';
import { installHook } from '../src/adapters/hook-installer.js';
import { hookEnvelopeFits } from '../src/core/hook-envelope-budget.js';
import { sessionDeclaredInRollout } from '../src/services/codex-session-rules.js';
import { findCodexRolloutBySessionId } from '../src/services/codex-transcript.js';
import { discoverRolloutSessions } from '../src/services/resumable-session-discovery.js';

const codexBin = process.env.BOTMUX_TEST_REAL_CODEX_BIN;
const HIDDEN = '<botmux_steward chat_id="oc_real_probe">hidden-only-steward-marker</botmux_steward>';
const RAW = 'Please return the local fixture answer.';

async function until(predicate: () => boolean, detail: () => string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`Timed out: ${detail()}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

async function localProvider(): Promise<{ server: Server; port: number; bodies: any[] }> {
  const bodies: any[] = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    for await (const chunk of req) raw += chunk;
    if (req.url === '/v1/models') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ data: [{ id: 'hidden-context-test', object: 'model', owned_by: 'local-test' }] }));
      return;
    }
    if (req.url !== '/v1/responses') { res.writeHead(404).end(); return; }
    bodies.push(JSON.parse(raw));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const message = { id: 'msg_local', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Local hidden-context answer.', annotations: [] }] };
    const response = { id: 'resp_local', object: 'response', created_at: 1, model: 'hidden-context-test', status: 'completed', output: [message], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } };
    const events = [
      { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item: { ...message, status: 'in_progress', content: [] } },
      { type: 'response.content_part.added', item_id: message.id, output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
      { type: 'response.output_text.delta', item_id: message.id, output_index: 0, content_index: 0, delta: 'Local hidden-context answer.' },
      { type: 'response.output_text.done', item_id: message.id, output_index: 0, content_index: 0, text: 'Local hidden-context answer.' },
      { type: 'response.output_item.done', output_index: 0, item: message },
      { type: 'response.completed', response },
    ];
    for (const [sequence_number, event] of events.entries()) res.write(`event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number })}\n\n`);
    res.end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected localhost provider');
  return { server, port: address.port, bodies };
}

function writeConfig(codexHome: string, workspace: string, port: number): void {
  writeFileSync(join(codexHome, 'config.toml'), `model = "hidden-context-test"
model_provider = "local_test"
check_for_update_on_startup = false
[analytics]
enabled = false
[model_providers.local_test]
name = "Isolated local test"
base_url = "http://127.0.0.1:${port}/v1"
wire_api = "responses"
requires_openai_auth = false
env_key = "BOTMUX_TEST_LOCAL_API_KEY"
[projects.${JSON.stringify(workspace)}]
trust_level = "trusted"
`);
}

function isolatedEnv(home: string, codexHome: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: home,
    CODEX_HOME: codexHome,
    TERM: 'xterm-256color',
    BOTMUX_TEST_LOCAL_API_KEY: 'local-fixture-only',
  };
}

function messageText(items: any[]): string {
  return items.flatMap(item => (item?.content ?? []).map((part: any) => part?.text).filter(Boolean)).join('\n');
}

function mainTurnBodies(bodies: any[]): any[] {
  return bodies.filter(body => {
    const items = body?.input ?? [];
    const userText = messageText(items.filter((item: any) => item?.role === 'user'));
    // The title request may repeat RAW, but it neither runs UserPromptSubmit nor
    // carries this turn's additionalContext. Developer entries can follow the
    // user item in the real request, so do not assume RAW is the final item.
    return userText.includes(RAW) && messageText(items).includes(HIDDEN);
  });
}

function expectHiddenContextIsNotUserText(body: any): void {
  expect(messageText(body.input ?? [])).toContain(HIDDEN);
  const userItems = (body.input ?? []).filter((item: any) => item?.role === 'user');
  expect(messageText(userItems)).toContain(RAW);
  expect(messageText(userItems)).not.toContain(HIDDEN);
}

function startAppServer(bin: string, cwd: string, env: Record<string, string>) {
  const child = spawn(bin, ['--dangerously-bypass-hook-trust', 'app-server', '--stdio'], {
    cwd, env, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  let buffer = '';
  let sequence = 0;
  const notifications: any[] = [];
  const pending = new Map<number, { resolve(value: any): void; reject(error: Error): void }>();
  child.stderr.on('data', chunk => { stderr += String(chunk); });
  child.stdout.on('data', chunk => {
    buffer += String(chunk);
    let newline: number;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      const entry = pending.get(message.id);
      if (entry) {
        pending.delete(message.id);
        if (message.error) entry.reject(new Error(JSON.stringify(message.error)));
        else entry.resolve(message.result);
      } else notifications.push(message);
    }
  });
  child.once('exit', code => {
    for (const entry of pending.values()) entry.reject(new Error(`Codex exited ${code}: ${stderr}`));
    pending.clear();
  });
  return {
    child, notifications,
    get stderr() { return stderr; },
    request(method: string, params: Record<string, unknown>): Promise<any> {
      const id = ++sequence;
      const result = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      return result;
    },
    notify(method: string) { child.stdin.write(`${JSON.stringify({ method })}\n`); },
  };
}

async function stop(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>(resolve => {
    const timer = setTimeout(() => child.kill('SIGKILL'), 1_000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    child.kill('SIGTERM');
  });
}

describe.skipIf(!codexBin)('real Codex hidden prompt injection', () => {
  it('UserPromptSubmit reaches the model without entering the visible prompt or history text', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'botmux-real-codex-hook-'));
    const codexHome = join(directory, '.codex');
    const workspace = join(directory, 'workspace');
    mkdirSync(codexHome); mkdirSync(workspace);
    const provider = await localProvider();
    writeConfig(codexHome, workspace, provider.port);
    const hookScript = join(directory, 'user-prompt-hook.mjs');
    const hookInput = join(directory, 'hook-input.json');
    writeFileSync(hookScript, `import { readFileSync, writeFileSync } from 'node:fs';
const input = readFileSync(0, 'utf8');
writeFileSync(process.argv[2], input);
process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: ${JSON.stringify(HIDDEN)} } }));
`);
    writeFileSync(join(codexHome, 'hooks.json'), JSON.stringify({
      hooks: {
        UserPromptSubmit: [{
          matcher: '*',
          hooks: [{ type: 'command', command: `"${process.execPath}" "${hookScript}" "${hookInput}"`, timeout: 10 }],
        }],
        Stop: [{ matcher: '*', hooks: [{ type: 'command', command: '/bin/true', timeout: 10 }] }],
      },
    }, null, 2));
    let terminal: pty.IPty | undefined;
    let exited = false;
    let screen = '';
    try {
      terminal = pty.spawn(codexBin!, [
        '--dangerously-bypass-approvals-and-sandbox',
        '--dangerously-bypass-hook-trust',
        '--no-alt-screen', '-C', workspace,
      ], { name: 'xterm-256color', cols: 140, rows: 40, cwd: workspace, env: isolatedEnv(directory, codexHome) });
      terminal.onData(data => { screen += data; });
      terminal.onExit(() => { exited = true; });
      await until(() => screen.includes('hidden-context-test') && screen.includes('›')
        && screen.includes(']7501;state=idle:app=codex'), () => screen);
      terminal.write(`\x1b[200~${RAW}\x1b[201~`);
      await until(() => screen.includes('Please return the local fixture'), () => screen);
      await new Promise(resolve => setTimeout(resolve, 150));
      terminal.write('\r');
      await until(() => mainTurnBodies(provider.bodies).length === 1,
        () => `main requests=${mainTurnBodies(provider.bodies).length}; all requests=${provider.bodies.length}; summaries=${JSON.stringify(provider.bodies.map(body => ({
          last: messageText([body.input?.at(-1)]).slice(0, 120),
          hidden: messageText(body.input ?? []).includes(HIDDEN),
        })))}; screen=${screen}`);
      expect(mainTurnBodies(provider.bodies)).toHaveLength(1);
      expectHiddenContextIsNotUserText(mainTurnBodies(provider.bodies)[0]);
      const visibleScreen = screen
        .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
        .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '');
      expect(visibleScreen).toContain(RAW);
      expect(visibleScreen).not.toContain(HIDDEN);
      expect(visibleScreen).not.toContain('Press t to trust');
      expect(visibleScreen).not.toContain('unexpected argument');
      const hookCalls = [JSON.parse(readFileSync(hookInput, 'utf8'))];
      expect(hookCalls).toHaveLength(1);
      expect(hookCalls[0].prompt).toBe(RAW);
      const historyPath = join(codexHome, 'history.jsonl');
      await until(() => existsSync(historyPath) && readFileSync(historyPath, 'utf8').includes(RAW), () => screen);
      const history = readFileSync(historyPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      expect(history.at(-1).text).toBe(RAW);
      expect(history.map(entry => entry.text).filter(Boolean).join('\n')).not.toContain(HIDDEN);
      console.log(JSON.stringify({
        probe: 'codex-tui-user-prompt-submit', hiddenDelivered: true,
        visibleHiddenContext: false, historyText: history.at(-1).text,
        mainRequests: 1, auxiliaryRequests: provider.bodies.length - 1, hookCalls: hookCalls.length,
      }));
    } finally {
      if (terminal && !exited) {
        terminal.kill();
        await until(() => exited, () => 'PTY did not exit', 3_000);
      }
      await new Promise<void>(resolve => provider.server.close(() => resolve()));
      rmSync(directory, { recursive: true, force: true });
    }
  }, 60_000);

  it('delivers the largest envelope the budget allows without cutting it', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'botmux-real-codex-hook-limit-'));
    const codexHome = join(directory, '.codex');
    const workspace = join(directory, 'workspace');
    mkdirSync(codexHome); mkdirSync(workspace);
    const provider = await localProvider();
    writeConfig(codexHome, workspace, provider.port);
    // Grow until one more character is refused, so the case follows the budget.
    let envelope = HIDDEN;
    while (hookEnvelopeFits(`${envelope}字`, 'codex')) envelope += '字';
    const hookScript = join(directory, 'user-prompt-hook.mjs');
    writeFileSync(hookScript, `process.stdin.resume();
process.stdin.on('end', () => process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: ${JSON.stringify(envelope)} } })));
`);
    writeFileSync(join(codexHome, 'hooks.json'), JSON.stringify({
      hooks: { UserPromptSubmit: [{ matcher: '*', hooks: [{ type: 'command', command: `"${process.execPath}" "${hookScript}"`, timeout: 10 }] }] },
    }));
    const child = spawn(codexBin!, [
      'exec', '--json', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', '--dangerously-bypass-hook-trust', RAW,
    ], { cwd: workspace, env: isolatedEnv(directory, codexHome), stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', chunk => { output += String(chunk); });
    child.stderr.on('data', chunk => { output += String(chunk); });
    child.stdin.end();
    try {
      await until(() => mainTurnBodies(provider.bodies).length > 0, () => output);
      const delivered = messageText(mainTurnBodies(provider.bodies)[0].input);
      expect(delivered.includes(envelope), `${Buffer.byteLength(envelope)} bytes were cut`).toBe(true);
    } finally {
      await stop(child);
      await new Promise<void>(resolve => provider.server.close(() => resolve()));
      rmSync(directory, { recursive: true, force: true });
    }
  }, 60_000);

  it('an opening shows only the user text, reaches the model whole, and its declarations survive /compact', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'botmux-real-codex-opening-'));
    const codexHome = join(directory, '.codex');
    const workspace = join(directory, 'workspace');
    const dataDir = join(directory, '.botmux', 'sessions');
    mkdirSync(codexHome); mkdirSync(workspace); mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(directory, '.botmux', '.dashboard-secret'), 'real-codex-opening-secret-0123456789abcdef', { mode: 0o600 });
    const provider = await localProvider();
    writeConfig(codexHome, workspace, provider.port);
    installHook('codex', {
      configPath: join(codexHome, 'hooks.json'), format: 'codex-hooks',
      userPromptSubmitCommand: botmuxShellCommand(['user-prompt-hook']),
    }, botmuxShellCommand(['hook', 'codex']));

    const sessionId = 'real-codex-opening';
    const rules = `<botmux_routing>\n${'固定规则。'.repeat(500)}\n</botmux_routing>\n\n<session_id>${sessionId}</session_id>`;
    const envelope = `${rules}\n\n<sender name="Sender" />`;
    // Stands in for the daemon: the opening's claim gets the envelope, later ones nothing.
    let unclaimed: string | undefined = envelope;
    const daemon = createServer((req, res) => {
      req.resume();
      if (!req.url?.endsWith('/prompt-ctx/claim')) { res.writeHead(404).end(); return; }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true, envelope: unclaimed }));
      unclaimed = undefined;
    });
    await new Promise<void>(resolve => daemon.listen(0, '127.0.0.1', resolve));
    const ipcPort = (daemon.address() as { port: number }).port;

    let terminal: pty.IPty | undefined;
    let exited = false;
    let screen = '';
    const requestFor = (text: string) => provider.bodies.find(body => {
      const items = body?.input ?? [];
      return messageText(items.filter((item: any) => item?.role === 'user')).includes(text) && messageText(items).includes('<botmux_routing>');
    });
    const copies = (body: any, text: string) => messageText(body?.input ?? []).split(text).length - 1;
    const userText = (body: any) => messageText((body?.input ?? []).filter((item: any) => item?.role === 'user'));
    try {
      terminal = pty.spawn(codexBin!, [
        '--dangerously-bypass-approvals-and-sandbox', '--dangerously-bypass-hook-trust', '--no-alt-screen', '-C', workspace,
      ], {
        name: 'xterm-256color', cols: 140, rows: 40, cwd: workspace,
        env: {
          ...isolatedEnv(directory, codexHome),
          SESSION_DATA_DIR: dataDir, BOTMUX_SESSION_ID: sessionId, BOTMUX_DAEMON_IPC_PORT: String(ipcPort),
        },
      });
      terminal.onData(data => { screen += data; });
      terminal.onExit(() => { exited = true; });
      await until(() => screen.includes('›') && screen.includes(']7501;state=idle:app=codex'), () => screen);

      const type = async (text: string) => {
        terminal!.write(text);
        await new Promise(resolve => setTimeout(resolve, 400));
        terminal!.write('\r');
      };
      await type(`\x1b[200~${RAW}\x1b[201~`);
      await until(() => !!requestFor(RAW), () => screen);
      expect(copies(requestFor(RAW), envelope)).toBe(1);
      expect(userText(requestFor(RAW))).not.toContain('<botmux_');
      const history = readFileSync(join(codexHome, 'history.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
      expect(history.map(entry => entry.text)).toEqual([RAW]);
      expect(screen).not.toContain('botmux_');

      const rollout = findCodexRolloutBySessionId(history[0].session_id, { codexHome })!;
      expect(sessionDeclaredInRollout(rollout)).toBe(sessionId);
      await until(() => readFileSync(rollout, 'utf8').includes('"task_complete"'), () => screen);
      expect(await discoverRolloutSessions(join(codexHome, 'sessions'), 10)).toEqual([]);

      await type('/compact');
      await until(() => readFileSync(rollout, 'utf8').includes('"type":"compacted"'), () => screen);
      await until(() => readFileSync(rollout, 'utf8').split('"task_complete"').length === 3, () => screen);
      const next = 'Continue after the compaction.';
      await type(`\x1b[200~${next}\x1b[201~`);
      await until(() => !!requestFor(next), () => `requests=${JSON.stringify(provider.bodies.map(userText))}; screen=${screen}`);
      expect(copies(requestFor(next), rules)).toBe(1);
      expect(userText(requestFor(next))).not.toContain('<botmux_');
    } finally {
      if (terminal && !exited) {
        terminal.kill();
        await until(() => exited, () => 'PTY did not exit', 3_000);
      }
      daemon.closeAllConnections();
      await new Promise<void>(resolve => daemon.close(() => resolve()));
      await new Promise<void>(resolve => provider.server.close(() => resolve()));
      rmSync(directory, { recursive: true, force: true });
    }
  }, 90_000);

  it('app-server accepts turn/start additionalContext with the root-level trust flag', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'botmux-real-codex-rpc-context-'));
    const codexHome = join(directory, '.codex');
    const workspace = join(directory, 'workspace');
    mkdirSync(codexHome); mkdirSync(workspace);
    const provider = await localProvider();
    writeConfig(codexHome, workspace, provider.port);
    // A no-op hook proves the app-server neither rejects the root-level flag nor
    // stops for an interactive trust review. Native additionalContext is tested
    // separately from UserPromptSubmit, so there is no duplicate fixture output.
    writeFileSync(join(codexHome, 'hooks.json'), JSON.stringify({
      hooks: { UserPromptSubmit: [{ matcher: '*', hooks: [{ type: 'command', command: '/bin/true', timeout: 10 }] }] },
    }));
    const app = startAppServer(codexBin!, workspace, isolatedEnv(directory, codexHome));
    try {
      await app.request('initialize', {
        clientInfo: { name: 'botmux-hidden-context-probe', version: '1.0.0' },
        capabilities: { experimentalApi: true },
      });
      app.notify('initialized');
      const started = await app.request('thread/start', {
        cwd: workspace, approvalPolicy: 'never', sandbox: 'danger-full-access', persistExtendedHistory: true,
      });
      const threadId = started.thread.id;
      await app.request('turn/start', {
        threadId,
        input: [{ type: 'text', text: RAW, text_elements: [] }],
        additionalContext: { botmux_steward: { kind: 'application', value: HIDDEN } },
      });
      await until(() => app.notifications.some(event => event.method === 'turn/completed'),
        () => JSON.stringify({ notifications: app.notifications, stderr: app.stderr }));
      expect(app.notifications.find(event => event.method === 'turn/completed')?.params.turn.status).toBe('completed');
      expect(mainTurnBodies(provider.bodies)).toHaveLength(1);
      expectHiddenContextIsNotUserText(mainTurnBodies(provider.bodies)[0]);
      console.log(JSON.stringify({ probe: 'codex-app-server-additional-context', completed: true, rootTrustFlagAccepted: true }));
    } finally {
      await stop(app.child);
      await new Promise<void>(resolve => provider.server.close(() => resolve()));
      rmSync(directory, { recursive: true, force: true });
    }
  }, 60_000);
});
