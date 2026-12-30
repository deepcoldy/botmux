/** Real Codex UserPromptSubmit / app-server additionalContext probes.
 * Opt in with BOTMUX_TEST_REAL_CODEX_BIN=/path/to/codex. All inference is served
 * by an isolated localhost fixture; no account, external provider or host home is
 * read. The TUI assertion uses node-pty because composer visibility is a PTY fact.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import * as pty from '../src/utils/pty.js';
import { botmuxShellCommand } from '../src/adapters/hook-command.js';
import { installHook } from '../src/adapters/hook-installer.js';
import { hookEnvelopeFits } from '../src/core/hook-envelope-budget.js';
import { keepSessionRules, sessionDeclaredInRollout } from '../src/services/codex-session-rules.js';
import { findCodexRolloutBySessionId } from '../src/services/codex-transcript.js';
import { discoverRolloutSessions } from '../src/services/resumable-session-discovery.js';

const codexBin = process.env.BOTMUX_TEST_REAL_CODEX_BIN;
const HIDDEN = '<botmux_steward chat_id="oc_real_probe">hidden-only-steward-marker</botmux_steward>';
const RAW = 'Please return the local fixture answer.';

function rolloutFiles(sessions: string): string[] {
  try {
    return (readdirSync(sessions, { recursive: true, encoding: 'utf8' })).filter(file => file.endsWith('.jsonl')).map(file => join(sessions, file));
  } catch { return []; }
}

async function until(predicate: () => boolean, detail: () => string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`Timed out: ${detail()}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

/** `command`: a shell command the model answers a request with, instead of text. */
async function localProvider(command: (body: any) => string | undefined = () => undefined): Promise<{ server: Server; port: number; bodies: any[] }> {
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
    const body = JSON.parse(raw);
    bodies.push(body);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const cmd = command(body);
    const message = { id: 'msg_local', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Local hidden-context answer.', annotations: [] }] };
    const response = { id: 'resp_local', object: 'response', created_at: 1, model: 'hidden-context-test', status: 'completed', output: [message], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } };
    const call = { id: 'fc_local', type: 'function_call', call_id: 'call_local', name: 'exec_command', status: 'completed', arguments: JSON.stringify({ cmd, yield_time_ms: 20_000 }) };
    const events = cmd ? [
      { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item: call },
      { type: 'response.output_item.done', output_index: 0, item: call },
      { type: 'response.completed', response: { ...response, output: [call] } },
    ] : [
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

  /** A claim the daemon answered, but whose answer the hook never got. */
  const LOST = Symbol('lost');
  type HookReport = { codexSubmissionId?: string; codexExtraCopy?: boolean };

  /** Codex as a botmux session runs it: the real installer and the real hook command, with
   *  `claim` standing in for the daemon's route. `ownHome`: a bot with a CODEX_HOME of its
   *  own whose working directory is `~`, next to one that uses `~/.codex`. */
  const botmuxSession = async (
    sessionId: string, claim: (report: HookReport) => string | undefined | typeof LOST | Promise<string | undefined>,
    { command, ownHome = false }: { command?: (body: any) => string | undefined; ownHome?: boolean } = {},
  ) => {
    const directory = mkdtempSync(join(tmpdir(), 'botmux-real-codex-opening-'));
    const userHome = join(directory, '.codex');
    const codexHome = ownHome ? join(directory, 'bots', 'one', 'codex') : userHome;
    const workspace = ownHome ? directory : join(directory, 'workspace');
    const dataDir = join(directory, '.botmux', 'sessions');
    for (const path of [userHome, codexHome, workspace, dataDir]) mkdirSync(path, { recursive: true });
    writeFileSync(join(directory, '.botmux', '.dashboard-secret'), 'real-codex-opening-secret-0123456789abcdef', { mode: 0o600 });
    const provider = await localProvider(command);
    writeConfig(codexHome, workspace, provider.port);
    const [userPromptSubmitCommand, hookCommand] = [botmuxShellCommand(['user-prompt-hook']), botmuxShellCommand(['hook', 'codex'])];
    for (const home of new Set([userHome, codexHome])) {
      installHook('codex', { configPath: join(home, 'hooks.json'), format: 'codex-hooks', userPromptSubmitCommand }, hookCommand);
    }
    const rules = `<botmux_routing>\n${'固定规则。'.repeat(500)}\n</botmux_routing>\n\n<session_id>${sessionId}</session_id>`;
    expect(keepSessionRules(sessionId, rules, dataDir)).toBe(true);
    const daemon = createServer(async (req, res) => {
      if (!req.url?.endsWith('/prompt-ctx/claim')) { req.resume(); res.writeHead(404).end(); return; }
      let body = '';
      for await (const chunk of req) body += chunk;
      const envelope = await claim(JSON.parse(body));
      if (envelope === LOST) { req.socket.destroy(); return; }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true, envelope }));
    });
    await new Promise<void>(resolve => daemon.listen(0, '127.0.0.1', resolve));
    const ipcPort = (daemon.address() as { port: number }).port;

    let terminal: pty.IPty | undefined;
    let exited = true;
    let screen = '';
    const stop = async () => {
      if (exited) return;
      terminal!.kill();
      await until(() => exited, () => 'PTY did not exit', 3_000);
    };
    const start = async (command: string[], target: string[] = []) => {
      exited = false;
      screen = '';
      terminal = pty.spawn(codexBin!, [
        ...command, '--dangerously-bypass-approvals-and-sandbox', '--dangerously-bypass-hook-trust', '--no-alt-screen', '-C', workspace, ...target,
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
    };
    const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    const submit = async (text: string) => { terminal!.write(text); await pause(400); terminal!.write('\r'); };
    const userText = (body: any) => messageText((body?.input ?? []).filter((item: any) => item?.role === 'user'));
    // The title request repeats the text, but gets no hook context.
    const requestFor = (text: string) => provider.bodies.find(body =>
      userText(body).includes(text) && messageText(body.input).includes('<botmux_routing>'));
    const copies = (body: any, text: string) => messageText(body?.input ?? []).split(text).length - 1;
    const recorded = (kind: string) => rolloutFiles(join(codexHome, 'sessions'))
      .reduce((count, file) => count + readFileSync(file, 'utf8').split(`"type":"${kind}"`).length - 1, 0);
    const completes = async (act: () => Promise<void>) => {
      const before = recorded('task_complete');
      await act();
      await until(() => recorded('task_complete') > before, () => screen);
      // Keys sent before the TUI itself is done are lost.
      await until(() => screen.match(/\]7501;state=\w+/g)?.at(-1) !== ']7501;state=working', () => screen);
    };
    return {
      codexHome, rules, start, stop, pause, submit, userText, requestFor, copies, completes, bodies: provider.bodies,
      key: (data: string) => terminal!.write(data),
      get screen() { return screen; },
      history: () => readFileSync(join(codexHome, 'history.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)),
      /** Send a message, and expect the model to be told the declarations exactly once with it. */
      ask: async (text: string, type = () => submit(`\x1b[200~${text}\x1b[201~`)) => {
        await completes(async () => {
          await type();
          await until(() => !!requestFor(text), () => `requests=${JSON.stringify(provider.bodies.map(userText))}; screen=${screen}`);
        });
        expect(copies(requestFor(text), rules)).toBe(1);
        expect(userText(requestFor(text))).not.toContain('<botmux_');
      },
      compact: () => completes(async () => {
        const before = recorded('compacted');
        await submit('/compact');
        await until(() => recorded('compacted') > before, () => screen);
      }),
      close: async () => {
        await stop();
        daemon.closeAllConnections();
        await new Promise<void>(resolve => daemon.close(() => resolve()));
        await new Promise<void>(resolve => provider.server.close(() => resolve()));
        rmSync(directory, { recursive: true, force: true });
      },
    };
  };

  it('an opening shows only the user text, reaches the model whole, and its declarations survive /compact, in a native fork too', async () => {
    const sessionId = 'real-codex-opening';
    // The opening's claim gets the envelope, later ones nothing.
    let unclaimed: string | undefined;
    const codex = await botmuxSession(sessionId, () => { const claimed = unclaimed; unclaimed = undefined; return claimed; });
    const envelope = unclaimed = `${codex.rules}\n\n<sender name="Sender" />`;
    try {
      await codex.start([]);
      await codex.ask(RAW);
      expect(codex.copies(codex.requestFor(RAW), envelope)).toBe(1);
      expect(codex.history().map(entry => entry.text)).toEqual([RAW]);
      expect(codex.screen).not.toContain('botmux_');

      const source = codex.history()[0].session_id;
      expect(sessionDeclaredInRollout(findCodexRolloutBySessionId(source, { codexHome: codex.codexHome })!)).toBe(sessionId);
      expect(await discoverRolloutSessions(join(codex.codexHome, 'sessions'), 10)).toEqual([]);

      await codex.compact();
      await codex.ask('Continue after the compaction.');

      // The fork's rollout does not repeat what it has from its source.
      await codex.stop();
      await codex.start(['fork'], [source]);
      await codex.ask('First message in the fork.');
      const fork = codex.history().at(-1).session_id;
      expect(fork).not.toBe(source);
      expect(sessionDeclaredInRollout(findCodexRolloutBySessionId(fork, { codexHome: codex.codexHome })!)).toBeUndefined();
      await codex.compact();
      await codex.ask('Continue the fork after its compaction.');
    } finally {
      await codex.close();
    }
  }, 150_000);

  it('the declarations come back with the next message once the conversation has lost them', async () => {
    const sessionId = 'real-codex-lost';
    let claimAnswered: (() => void) | undefined;
    let opening: string | undefined;
    const codex = await botmuxSession(sessionId, async () => {
      const claimed = opening;
      opening = undefined;
      if (claimed) await new Promise<void>(resolve => { claimAnswered = resolve; });
      return claimed;
    });
    opening = `${codex.rules}\n\n<sender name="Sender" />`;
    /** Edit the last message and send it again, as Esc Esc Enter does. */
    const edit = async (last: string, suffix: string) => {
      await codex.ask(last + suffix, async () => {
        const from = codex.screen.length;
        const shown = (text: string) => until(() => codex.screen.includes(text, from), () => codex.screen);
        codex.key('\x1b'); await codex.pause(400);
        codex.key('\x1b'); await shown('Browsing transcript');
        codex.key('\r'); await shown('Conversation reverted');
        await codex.pause(500);
        await codex.submit(suffix);
      });
      // Codex may refuse, and only put the text back in the composer.
      expect(codex.copies(codex.requestFor(last + suffix), last), `${last} was not rewound`).toBe(1);
    };
    try {
      await codex.start([]);
      // Interrupted while its hook waits for the claim: Codex drops the hook's output.
      await codex.submit(`\x1b[200~${RAW}\x1b[201~`);
      await until(() => !!claimAnswered, () => codex.screen);
      codex.key('\x1b');
      await codex.pause(500);
      claimAnswered!();
      await codex.pause(1500);
      expect(codex.requestFor(RAW)).toBeUndefined();
      codex.key('\x15');
      await codex.ask('Asked again.');

      // Codex cannot rewind a conversation with a message it dropped that way.
      await codex.submit('/new');
      await codex.pause(1500);
      await codex.ask('First.');
      await edit('First.', ' Edited.');
      await codex.ask('Second.');
      await edit('Second.', ' Edited.');
      await codex.ask('Third.');
      await edit('Third.', ' Edited.');
      await codex.compact();
      await codex.ask('Fourth.');
    } finally {
      await codex.close();
    }
  }, 150_000);

  it('a Codex that runs the hook of its CODEX_HOME and of ~ is told the declarations once, whichever claims what', async () => {
    const sessionId = 'real-codex-two-hooks';
    const claims: Array<string | typeof LOST | undefined> = [];
    const reports: HookReport[] = [];
    const codex = await botmuxSession(sessionId, report => {
      reports.push(report);
      return claims.shift();
    }, { ownHome: true });
    const opening = `${codex.rules}\n\n<sender name="Sender" />`;
    /** Both hooks have to have asked, or the case is not the one it is about. */
    const ask = async (text: string, ...answers: typeof claims) => {
      reports.length = 0;
      claims.splice(0, claims.length, ...answers);
      await codex.ask(text);
      expect(reports.map(report => report.codexExtraCopy).sort()).toEqual([false, true]);
      const ids = reports[0]!.codexSubmissionId?.split(':');
      expect(ids).toHaveLength(2);
      for (const id of ids!) expect(id).toMatch(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i);
      expect(reports[1]!.codexSubmissionId).toBe(reports[0]!.codexSubmissionId);
      return codex.copies(codex.requestFor(text), '<sender name="Sender" />');
    };
    try {
      await codex.start([]);
      expect(await ask('First to ask gets it.', opening)).toBe(1);
      await codex.compact();
      await ask('Continue after the compaction.');
      for (const [text, answers, senders] of [
        ['Second to ask gets it.', [undefined, opening], 1],
        ['The answer is lost.', [LOST], 0],
        ['Typed in the terminal.', [], 0],
      ] as const) {
        await codex.submit('/new');
        await codex.pause(1500);
        expect(await ask(text, ...answers), text).toBe(senders);
      }
    } finally {
      await codex.close();
    }
  }, 150_000);

  it('a Codex the model runs in its shell is not told it is the botmux session', async () => {
    const nested = 'Review the change.';
    let command: string | undefined = `"${codexBin}" exec --dangerously-bypass-hook-trust --skip-git-repo-check '${nested}'`;
    const codex = await botmuxSession('real-codex-nested', () => undefined, { command: body => {
      if (!codex.userText(body).includes(RAW) || !body.tools?.some((tool: any) => tool.name === 'exec_command')) return undefined;
      const once = command;
      command = undefined;
      return once;
    } });
    try {
      await codex.start([]);
      await codex.ask(RAW);
      const request = codex.bodies.find(body => codex.userText(body).includes(nested));
      expect(request).toBeDefined();
      expect(codex.copies(request, codex.rules)).toBe(0);
    } finally {
      await codex.close();
    }
  }, 60_000);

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
