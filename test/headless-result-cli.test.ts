import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { spawnTsScript } from './helpers/ts-runner.js';

const app = 'cli_headless_test';
const id = 'hl_result_test';
const sessionId = 'headless-result-session';
const triggerId = 'trg_result_test';
let root: string;
let replies: [number, object][];
let requests: string[];
let triggerReply: object;
let stallBody: boolean;
let server: ReturnType<typeof createServer>;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'headless-result-'));
  mkdirSync(join(root, '.botmux'));
  writeFileSync(join(root, '.botmux', '.dashboard-secret'), 'headless-local-fixture', { mode: 0o600 });
  requests = [];
  replies = [];
  triggerReply = { ok: true, triggerId };
  stallBody = false;
  server = createServer((req, res) => {
    // Sequence assertions cover the botmux IPC calls only. Host loopback
    // probers may GET / on every newly bound random port (Go-http-client,
    // Host 127.0.0.1 then localhost); recording those ambient probes would
    // make the exact request arrays fail on machines running such a hook.
    if (!req.url?.startsWith('/api/')) {
      res.writeHead(404).end();
      return;
    }
    requests.push(`${req.method} ${req.url}`);
    const [status, body]: [number, object] = req.method === 'POST' && req.url === '/api/trigger'
      ? [202, triggerReply]
      : replies.length > 1 ? replies.shift()! : replies[0] ?? [500, { error: 'unexpected_request' }];
    res.writeHead(status, { 'Content-Type': 'application/json' });
    if (stallBody) {
      res.write('{"ok":');
      const fallback = setTimeout(() => res.end('true,"state":"completed"}'), 3000);
      res.on('close', () => clearTimeout(fallback));
    } else {
      res.end(JSON.stringify(body));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing test port');
  mkdirSync(join(root, 'dashboard-daemons'));
  writeFileSync(join(root, 'dashboard-daemons', app + '.json'), JSON.stringify({ larkAppId: app, ipcPort: address.port, lastHeartbeat: Date.now() }));
  mkdirSync(join(root, 'headless-sessions'));
  const now = new Date().toISOString();
  writeFileSync(join(root, 'headless-sessions', id + '.json'), JSON.stringify({
    schemaVersion: 1, id, larkAppId: app, sessionId, title: 'Headless result test', latestTriggerId: triggerId, createdAt: now, updatedAt: now,
  }));
});
afterEach(async () => {
  await new Promise<void>(done => server.close(() => done()));
  rmSync(root, { recursive: true, force: true });
});

async function cli(...args: string[]) {
  const child = spawnTsScript('src/cli.ts', ['headless', ...args, '--json'], {
    env: { ...process.env, HOME: root, USERPROFILE: root, SESSION_DATA_DIR: root },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stdout!.on('data', chunk => { out += chunk; });
  child.stderr!.on('data', chunk => { err += chunk; });
  const [code] = await once(child, 'close');
  if (!out.trim()) throw new Error(err);
  return { code, body: JSON.parse(out) };
}

const get = `GET /api/sessions/${sessionId}/trigger-result?triggerId=${triggerId}`;

it('returns nonzero for an interrupted trigger from result and run --wait without resubmitting', async () => {
  replies = [[200, { ok: true, state: 'interrupted', triggerId }]];
  const read = await cli('result', id);
  expect(read.body.state).toBe('interrupted');
  expect(read.code).toBe(1);
  const run = await cli('run', '--session', id, 'do work', '--wait', '--timeout', '1');
  expect(run.body.trigger.triggerId).toBe(triggerId);
  expect(run.body.result.state).toBe('interrupted');
  expect(run.code).toBe(1);
  expect(requests).toEqual([get, 'POST /api/trigger', get]);
}, 30000);

it('returns a malformed lookup error immediately without polling it as a running turn', async () => {
  replies = [[400, { ok: false, triggerId, errorCode: 'bad_request', error: 'invalid_trigger_id', message: 'lookup failed', output: { content: 'unverified' } }]];
  const result = await cli('wait', id, '--timeout', '1');
  expect(result.body).toEqual({ ok: false, triggerId, errorCode: 'bad_request', error: 'invalid_trigger_id', message: 'lookup failed' });
  expect(result.code).toBe(1);
  expect(requests).toEqual([get]);
}, 30000);

it('recovers a transient read failure and keeps polling a healthy running task', async () => {
  replies = [[503, { ok: false, error: 'temporarily unavailable' }], [200, { ok: true, state: 'running', triggerId }], [200, { ok: true, state: 'completed', triggerId, output: { content: 'done' } }]];
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing test port');
  const probe = await fetch(`http://127.0.0.1:${address.port}/`);
  expect(probe.status).toBe(404);
  const result = await cli('wait', id, '--timeout', '5');
  expect(result).toMatchObject({ code: 0, body: { state: 'completed', output: { content: 'done' } } });
  expect(requests).toEqual([get, get, get]);
}, 30000);

it('closes a stalled result read at the wait deadline without claiming a completed turn', async () => {
  stallBody = true;
  replies = [[200, {}]];
  const result = await cli('wait', id, '--timeout', '1');
  expect(result).toMatchObject({ code: 1, body: { ok: false, timedOut: true } });
  expect(requests).toEqual([get]);
}, 30000);

it('does not expose a mismatched result or accidentally look up the latest turn after a missing receipt id', async () => {
  replies = [[200, { ok: true, state: 'completed', triggerId: 'different', output: { content: 'another turn' } }]];
  const result = await cli('result', id);
  expect(result).toMatchObject({ code: 1, body: { ok: false } });
  expect(result.body).not.toHaveProperty('output');
  triggerReply = { ok: true };
  const run = await cli('run', '--session', id, 'do work', '--wait');
  expect(run).toMatchObject({ code: 1, body: { trigger: { ok: true }, result: { ok: false } } });
  expect(requests).toEqual([get, 'POST /api/trigger']);
}, 30000);

it('keeps an HTTP failure with a misleading completed body out of the caller output', async () => {
  replies = [[503, { ok: true, state: 'completed', triggerId, output: { content: 'unconfirmed output' } }]];
  const result = await cli('result', id);
  expect(result).toMatchObject({ code: 1, body: { ok: false } });
  expect(result.body).not.toHaveProperty('output');
  expect(requests).toEqual([get]);
}, 30000);

it('rejects a completed receipt that omits the requested trigger id instead of trusting an unbound turn', async () => {
  replies = [[200, { ok: true, state: 'completed', output: { content: 'unbound turn output' } }]];
  const result = await cli('result', id);
  expect(result).toMatchObject({ code: 1, body: { ok: false } });
  expect(result.body).not.toHaveProperty('output');
  expect(requests).toEqual([get]);
}, 30000);

it('preserves the last running state in the timeout body while the wait exits non-zero', async () => {
  replies = [[200, { ok: true, state: 'running', triggerId }]];
  expect(await cli('result', id)).toEqual({ code: 0, body: { ok: true, state: 'running', triggerId } });
  // Reconciled with master #4368's total-deadline contract: a wait that
  // expires on a still-running turn is a non-success for automation
  // (code 1, ok:false), while the last observed running state is preserved.
  const timedOut = await cli('wait', id, '--timeout', '1');
  expect(timedOut).toMatchObject({ code: 1, body: { ok: false, state: 'running', triggerId, timedOut: true } });
}, 30000);
