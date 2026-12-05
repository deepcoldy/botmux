/** Real Codex and durable updater, using an isolated home and localhost provider.
 * Opt in with BOTMUX_TEST_REAL_CODEX_BIN=/path/to/codex. */
import { spawn, execFileSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import * as store from '../src/services/session-store.js';
import { SessionPromptInjectionUpdater } from '../src/core/session-prompt-injection-update.js';
import { buildFollowUpCliInput } from '../src/core/session-manager.js';
import type { DaemonSession } from '../src/core/types.js';

const codexBin = process.env.BOTMUX_TEST_REAL_CODEX_BIN;

async function until(predicate: () => boolean, detail: () => string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`Timed out: ${detail()}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

function startAppServer(bin: string, cwd: string, env: Record<string, string>) {
  const child = spawn(bin, ['app-server', '--stdio'], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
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


describe.skipIf(!codexBin)('existing-session mode change with real Codex', () => {
  it('cold-resumes the same native conversation in both modes and accepts subsequent input', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'botmux-real-mode-update-'));
    const codexHome = join(directory, '.codex');
    const workspace = join(directory, 'workspace');
    mkdirSync(codexHome); mkdirSync(workspace);
    const requests: Array<{ method: string; path: string }> = [];
    const server = createServer(async (req, res) => {
      requests.push({ method: req.method ?? '', path: req.url ?? '' });
      for await (const _chunk of req) { /* local fixture input */ }
      if (req.url === '/v1/models') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ data: [{ id: 'quiet-resume-test', object: 'model', owned_by: 'local-test' }] }));
        return;
      }
      if (req.url !== '/v1/responses') { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const message = { id: 'msg_local', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Local seed answer.', annotations: [] }] };
      const response = { id: 'resp_local', object: 'response', created_at: 1, model: 'quiet-resume-test', status: 'completed', output: [message], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } };
      const events = [
        { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
        { type: 'response.output_item.added', output_index: 0, item: { ...message, status: 'in_progress', content: [] } },
        { type: 'response.content_part.added', item_id: message.id, output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
        { type: 'response.output_text.delta', item_id: message.id, output_index: 0, content_index: 0, delta: 'Local seed answer.' },
        { type: 'response.output_text.done', item_id: message.id, output_index: 0, content_index: 0, text: 'Local seed answer.' },
        { type: 'response.output_item.done', output_index: 0, item: message },
        { type: 'response.completed', response },
      ];
      for (const [sequence_number, event] of events.entries()) res.write(`event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number })}\n\n`);
      res.end();
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected localhost TCP provider');
    writeFileSync(join(codexHome, 'config.toml'), `model = "quiet-resume-test"
model_provider = "local_test"
check_for_update_on_startup = false
[analytics]
enabled = false
[model_providers.local_test]
name = "Isolated local test"
base_url = "http://127.0.0.1:${address.port}/v1"
wire_api = "responses"
requires_openai_auth = false
env_key = "BOTMUX_TEST_LOCAL_API_KEY"
[projects.${JSON.stringify(workspace)}]
trust_level = "trusted"
`);

    const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: directory, CODEX_HOME: codexHome, TERM: 'xterm-256color', BOTMUX_TEST_LOCAL_API_KEY: 'local-fixture-only' };
    const processes: ChildProcessWithoutNullStreams[] = [];
    let active: ReturnType<typeof startAppServer>;
    const errors: unknown[] = [];
    let updater: SessionPromptInjectionUpdater | undefined;
    async function connect() {
      active = startAppServer(codexBin!, workspace, env); processes.push(active.child);
      await active.request('initialize', { clientInfo: { name: 'botmux-mode-update-test', version: '1.0.0' }, capabilities: { experimentalApi: true } });
      active.notify('initialized');
    }
    async function submit(threadId: string, text: string) {
      const before = active.notifications.filter(event => event.method === 'turn/completed').length;
      await active.request('turn/start', { threadId, input: [{ type: 'text', text, text_elements: [] }] });
      await until(() => active.notifications.filter(event => event.method === 'turn/completed').length > before, () => JSON.stringify({ notifications: active.notifications, stderr: active.stderr }));
      expect(active.notifications.filter(event => event.method === 'turn/completed').at(-1)?.params.turn.status).toBe('completed');
    }
    try {
      await connect();
      const started = await active!.request('thread/start', { cwd: workspace, approvalPolicy: 'never', sandbox: 'danger-full-access', persistExtendedHistory: true });
      const threadId = started.thread.id;
      await submit(threadId, 'Create local seed history.');
      store.init('real-mode-update');
      const row = store.createSession('local-fixture', 'root-fixture', 'existing');
      Object.assign(row, { cliId: 'codex', cliSessionId: threadId, promptInjection: 'default', workingDir: workspace }); store.updateSession(row);
      const ds = { session: row, worker: { killed: false }, workerReady: true, cliReady: true, initConfig: { promptInjection: 'default' } } as unknown as DaemonSession;
      const restoredIds: string[] = [];
      updater = new SessionPromptInjectionUpdater({
        live: id => id === row.sessionId ? ds : undefined, unsupported: () => undefined,
        idle: () => true, lock: fn => fn(), error: error => errors.push(error),
        ready: (ds, mode) => !!ds.worker && ds.workerReady === true && ds.cliReady === true && ds.initConfig?.promptInjection === mode,
        coldUpdate: async (_ds, owns, commit) => {
          expect(owns()).toBe(true); await stop(active!.child);
          ds.worker = null; ds.session.suspendedColdResume = true; store.updateSession(ds.session); commit();
          const countBeforeResume = requests.filter(request => request.path === '/v1/responses').length;
          await connect();
          const restored = await active!.request('thread/resume', { threadId: ds.session.cliSessionId, cwd: workspace, approvalPolicy: 'never', sandbox: 'danger-full-access', persistExtendedHistory: true });
          restoredIds.push(restored.thread.id);
          expect(restored.thread.turns.length).toBeGreaterThan(0);
          expect(requests.filter(request => request.path === '/v1/responses')).toHaveLength(countBeforeResume);
          ds.worker = { killed: false } as any; ds.workerReady = true; ds.cliReady = true;
          ds.initConfig = { promptInjection: ds.session.promptInjection } as any;
          return true;
        },
      });
      for (const mode of ['none', 'default'] as const) {
        updater.queue(mode); await updater.flush();
        expect(errors).toEqual([]);
        const saved = store.getSessionFresh(row.sessionId)!;
        expect(saved).toMatchObject({ cliSessionId: threadId, promptInjection: mode, promptInjectionUpdate: { state: 'applied' } });
        const raw = `Local follow-up in ${mode} mode.`;
        const input = buildFollowUpCliInput(raw, saved.sessionId, { cliId: 'codex', promptInjection: saved.promptInjection });
        if (mode === 'none') expect(input.content).toBe(raw);
        else { expect(input.content).toContain(raw); expect(input.content).not.toBe(raw); }
        await submit(threadId, input.content);
      }
      expect(restoredIds).toEqual([threadId, threadId]);
      expect(requests.filter(request => request.path === '/v1/responses')).toHaveLength(3);
      const report = { version: execFileSync(codexBin!, ['--version'], { env, encoding: 'utf8' }).trim(), threadId, restoredIds, modes: ['none', 'default'], completedTurns: 3, provider: 'localhost', extraResumeInference: 0 };
      if (process.env.BOTMUX_TEST_REAL_CODEX_REPORT) writeFileSync(process.env.BOTMUX_TEST_REAL_CODEX_REPORT, JSON.stringify(report, null, 2));
      console.log(JSON.stringify(report));
    } finally {
      updater?.stop();
      for (const child of processes) await stop(child);
      await new Promise<void>(resolve => server.close(() => resolve()));
      rmSync(directory, { recursive: true, force: true });
    }
  }, 60_000);
});
