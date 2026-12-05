import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { spawnTsScript } from './helpers/ts-runner.js';

const id = 'job-42';
const path = '/api/headless/invocations/' + id;
let home: string;
let server: Server;
let requests: string[];
let reply: (res: ServerResponse) => void;
function json(res: ServerResponse, body: unknown, code = 200): void {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'botmux-invoke-result-'));
  mkdirSync(join(home, '.botmux'));
  writeFileSync(join(home, '.botmux', '.dashboard-secret'), 'local-invocation-fixture', { mode: 0o600 });
  requests = [];
  server = createServer((req, res) => {
    if (!req.url?.startsWith('/api/')) { res.writeHead(404).end(); return; }
    requests.push(req.method + ' ' + req.url);
    reply(res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing port');
  mkdirSync(join(home, 'dashboard-daemons'));
  writeFileSync(join(home, 'dashboard-daemons', 'cli_m.json'), JSON.stringify({
    larkAppId: 'cli_m', ipcPort: address.port, lastHeartbeat: Date.now(),
  }));
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>(done => server.close(() => done()));
  rmSync(home, { recursive: true, force: true });
});
async function cli(...args: string[]) {
  const child = spawnTsScript('src/cli.ts', ['session', 'invoke', ...args, '--bot', 'cli_m', '--json'], {
    env: { ...process.env, HOME: home, USERPROFILE: home, SESSION_DATA_DIR: home }, stdio: ['ignore','pipe','pipe'],
  });
  let text = '', stderr = '';
  child.stdout!.on('data', c => { text += String(c); });
  child.stderr!.on('data', c => { stderr += String(c); });
  const [code] = await once(child, 'close');
  if (!text.trim()) throw new Error(stderr);
  return { code, body: JSON.parse(text) };
}
it('does not treat an empty or mismatched lookup as an accepted result', async () => {
  for (const body of [{ ok: true }, { ok: true, result: { requestId: 'unrelated', state: 'completed', output: 'unrelated text' } }]) {
    reply = res => json(res, body);
    const result = await cli('result', '--request-id', id);
    expect(result.code).toBe(1);
    expect(result.body.ok).toBe(false);
    expect(JSON.stringify(result.body)).not.toContain('unrelated text');
  }
  expect(requests).toEqual(['GET ' + path, 'GET ' + path]);
}, 30_000);
it('bounds a stalled initial lookup by wait-ms without reporting late output', async () => {
  let received = 0;
  reply = res => {
    received = Date.now();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"ok":true,');
    const slow = setTimeout(() => res.end('"result":{"requestId":"job-42","state":"completed","output":"late"}}'), 2500);
    res.on('close', () => clearTimeout(slow));
  };
  const result = await cli('result', '--request-id', id, '--wait-ms', '200');
  expect(received).toBeGreaterThan(0);
  expect(Date.now() - received).toBeLessThan(2000);
  expect(result.code).toBe(1);
  expect(result.body.ok).toBe(false);
  expect(requests).toEqual(['GET ' + path]);
}, 30_000);
it('retains the last confirmed running state when a later read stalls, with one submission', async () => {
  const file = join(home, 'request.json');
  writeFileSync(file, JSON.stringify({ requestId: id, prompt: 'Fixture', model: 'local-fixture',
    deadlineMs: 30_000, outputSchema: { type: 'string' } }));
  const running = { ok: true, result: { requestId: id, state: 'running' } };
  reply = res => {
    if (requests.length === 1) json(res, running);
    else res.writeHead(200, { 'content-type': 'application/json' }).write('{"ok":');
  };
  const result = await cli('start', '--request-file', file, '--wait-ms', '1000');
  expect(result).toEqual({ code: 0, body: running });
  expect(requests).toEqual(['POST /api/headless/invocations', 'GET ' + path]);
}, 30_000);

it('prints native failure states and an explicitly unsupported capability with their original exit codes', async () => {
  const unsupported = { ok: true, capability: { supported: false, reason: 'unsupported' } };
  reply = res => json(res, unsupported);
  expect(await cli('capabilities')).toEqual({ code: 0, body: unsupported });
  const failed = { ok: true, result: { requestId: id, state: 'timed_out', error: 'deadline' } };
  reply = res => json(res, failed);
  expect(await cli('result', '--request-id', id)).toEqual({ code: 1, body: failed });
  reply = res => json(res, { ok: false, error: 'access_denied', result: { output: 'unrelated text' } }, 403);
  expect(await cli('result', '--request-id', id)).toEqual({ code: 1, body: { ok: false, error: 'access_denied' } });
  expect(requests).toEqual(['GET /api/headless/invocations/capabilities', 'GET ' + path, 'GET ' + path]);
}, 60_000);
