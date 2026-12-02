import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { Socket } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { cmdHeadless, parseHeadlessArgs } from '../src/cli/headless-command.js';
import {
  createHeadlessRecord,
  headlessChatId,
  isHeadlessChatId,
  isHeadlessId,
  newHeadlessId,
  readHeadlessSession,
  saveHeadlessSession,
} from '../src/services/headless-session-store.js';
import { isHttpVirtualSession } from '../src/core/types.js';

describe('headless command parsing', () => {
  it('parses run with a session prefix and wait options', () => {
    const parsed = parseHeadlessArgs([
      'run',
      'hl_123',
      'say',
      'hello',
      '--wait',
      '--timeout',
      '7',
      '--json',
    ]);
    expect(parsed).toMatchObject({
      ok: true,
      kind: 'run',
      session: 'hl_123',
      prompt: 'say hello',
      wait: true,
      timeoutMs: 7000,
      json: true,
    });
  });

  it('parses send as an existing-session run', () => {
    const parsed = parseHeadlessArgs(['send', '--session', 'bmx-session', '--prompt', 'continue']);
    expect(parsed).toMatchObject({
      ok: true,
      kind: 'run',
      session: 'bmx-session',
      prompt: 'continue',
    });
  });

  it('rejects invalid reasoning effort and unknown flags', () => {
    expect(parseHeadlessArgs(['create', '--reasoning-effort', 'extreme']).ok).toBe(false);
    expect(parseHeadlessArgs(['result', 'hl_1', '--wat']).ok).toBe(false);
  });

  it('parses publish and bind targets', () => {
    expect(parseHeadlessArgs([
      'publish', 'hl_1', '--into', 'om_1', '--trigger-id', 'trg_1', '--json',
    ])).toMatchObject({
      ok: true,
      kind: 'publish',
      session: 'hl_1',
      rootMessageId: 'om_1',
      triggerId: 'trg_1',
      json: true,
    });

    expect(parseHeadlessArgs([
      'bind', 'hl_1', '--chat-id', 'oc_1', '--scope', 'thread', '--title', 'Hello replay',
      '--trigger-id', 'trg_1',
    ])).toMatchObject({
      ok: true,
      kind: 'bind',
      session: 'hl_1',
      chatId: 'oc_1',
      scope: 'thread',
      title: 'Hello replay',
      replay: 'latest',
      triggerId: 'trg_1',
    });

    expect(parseHeadlessArgs(['publish', 'hl_1', '--chat-id']).ok).toBe(false);
    expect(parseHeadlessArgs(['bind', 'hl_1', '--chat-id', 'oc_1', '--into', 'om_1', '--scope']).ok).toBe(false);
    expect(parseHeadlessArgs(['bind', 'hl_1', '--chat-id', 'oc_1', '--scope', 'chat']).ok).toBe(false);
  });

  it('parses result lookup with an explicit trigger id', () => {
    expect(parseHeadlessArgs([
      'result', 'hl_1', '--trigger-id', 'trg_1', '--json',
    ])).toMatchObject({
      ok: true,
      kind: 'result',
      session: 'hl_1',
      triggerId: 'trg_1',
      wait: false,
      json: true,
    });
  });
});

describe('headless command waits over daemon HTTP', () => {
  let dir: string;
  let previousDataDir: string | undefined;
  let server: Server;
  let record: ReturnType<typeof createHeadlessRecord>;
  let output: string;
  const sockets = new Set<Socket>();
  // Sockets carrying the protocol requests under test. The all-connection
  // `sockets` set is for teardown; release assertions must only count these,
  // because the host environment may probe the ephemeral port with unrelated
  // connections that never belong to the wait protocol.
  const protocolSockets = new Set<Socket>();
  let mode: 'completed' | 'failed' | 'running' | 'headers' | 'body' | 'later-headers' | 'invalid';
  let lookups: number;
  let observedPaths: string[];

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'botmux-headless-http-'));
    previousDataDir = process.env.SESSION_DATA_DIR;
    process.env.SESSION_DATA_DIR = dir;
    // unit-setup fences HOME before this module loads; only a synthetic secret
    // is written. Authentication and the loopback HTTP transport stay real.
    const authDir = join(homedir(), '.botmux');
    mkdirSync(authDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(authDir, '.dashboard-secret'), 'headless-test-only-secret', { mode: 0o600 });
    record = createHeadlessRecord({ sessionId: 'session-http', larkAppId: 'app-http', title: 'HTTP wait' });
    record.latestTriggerId = 'trigger-http';
    saveHeadlessSession(record);
    mode = 'completed';
    lookups = 0;
    observedPaths = [];
    output = '';
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      output += String(chunk);
      return true;
    }) as typeof process.stdout.write);
    server = createServer((req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      if (pathname === '/api/trigger') {
        observedPaths.push(req.url!);
        req.resume();
        res.end(JSON.stringify({ ok: true, state: 'running', triggerId: record.latestTriggerId }));
        return;
      }
      // This fixture binds an ephemeral loopback port, and the host environment
      // sends unrelated root-path probes to fresh listening ports (observed as
      // `GET /` with a Go-http-client user agent). Those probes must not enter
      // the wait protocol: they are not counted as lookups, must not hit the
      // stall modes, and their sockets are not part of the abort-release
      // assertion. Answer them immediately and ignore them.
      if (!/^\/api\/sessions\/[^/]+\/trigger-result$/.test(pathname)) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found');
        return;
      }
      observedPaths.push(req.url!);
      lookups++;
      const protocolSocket = req.socket;
      protocolSockets.add(protocolSocket);
      protocolSocket.once('close', () => protocolSockets.delete(protocolSocket));
      if (mode === 'headers' || (mode === 'later-headers' && lookups > 1)) return;
      if (mode === 'body') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('{"ok":');
        return;
      }
      if (mode === 'invalid') { res.end('not JSON'); return; }
      res.end(JSON.stringify({
        ok: true,
        state: mode === 'later-headers' ? 'running' : mode,
        triggerId: record.latestTriggerId,
        ...(mode === 'completed' ? { output: { content: 'done' } } : {}),
      }));
    });
    server.on('connection', socket => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('expected TCP listener');
    mkdirSync(join(dir, 'dashboard-daemons'));
    writeFileSync(join(dir, 'dashboard-daemons', 'test.json'), JSON.stringify({
      larkAppId: record.larkAppId, ipcPort: address.port, lastHeartbeat: Date.now(),
    }));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
    sockets.clear();
    protocolSockets.clear();
    if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
    else process.env.SESSION_DATA_DIR = previousDataDir;
    rmSync(dir, { recursive: true, force: true });
  });

  async function invoke(command: 'run' | 'wait', timeout = '1') {
    const args = command === 'run'
      ? ['run', '--session', record.id, '--prompt', 'hello', '--wait']
      : ['wait', record.id];
    const started = performance.now();
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    try {
      const code = await Promise.race([
        cmdHeadless([...args, '--timeout', timeout, '--json']),
        new Promise<never>((_, reject) => {
          watchdog = setTimeout(() => reject(new Error('command exceeded test watchdog')), 3000);
        }),
      ]);
      const body = JSON.parse(output.trim());
      return { code, body, result: command === 'run' ? body.result : body, elapsed: performance.now() - started };
    } finally {
      clearTimeout(watchdog);
    }
  }

  it.each(['run', 'wait'] as const)('%s returns completed output and failure exit status', async command => {
    expect(await invoke(command)).toMatchObject({ code: 0, result: { state: 'completed', output: { content: 'done' } } });
    output = '';
    mode = 'failed';
    expect(await invoke(command)).toMatchObject({ code: 1, result: { state: 'failed' } });
  });

  it.each(['run', 'wait'] as const)('%s returns nonzero on deadline without claiming the turn was cancelled', async command => {
    mode = 'running';
    const result = await invoke(command);
    expect(result).toMatchObject({ code: 1, body: { ok: false }, result: { state: 'running', timedOut: true } });
    expect(result.elapsed).toBeLessThan(2500);
    expect(observedPaths.every(path => path === '/api/trigger' || path.includes('/trigger-result'))).toBe(true);
  });

  it.each(['headers', 'body'] as const)('bounds a stalled HTTP %s and releases its connection', async stalled => {
    mode = stalled;
    const result = await invoke('wait');
    expect(result).toMatchObject({ code: 1, body: { ok: false }, result: { timedOut: true } });
    expect(result.result.state).toBeUndefined();
    expect(result.elapsed).toBeLessThan(2500);
    await vi.waitFor(() => expect(protocolSockets.size).toBe(0), { timeout: 2000 });
  });

  it('keeps the last observed running state if a later request stalls', async () => {
    mode = 'later-headers';
    const result = await invoke('wait', '2');
    expect(lookups).toBe(2);
    expect(result).toMatchObject({ code: 1, result: { state: 'running', timedOut: true } });
    await vi.waitFor(() => expect(protocolSockets.size).toBe(0), { timeout: 2000 });
  });

  it('fails immediately on a malformed response instead of polling until deadline', async () => {
    mode = 'invalid';
    const outcome = await invoke('wait');
    expect(outcome).toMatchObject({ code: 1, result: { ok: false } });
    expect(lookups).toBe(1);
    // The `!latest.ok` return is a fast-fail on a deterministic shape error;
    // without it the loop polls until the 1s deadline, which the count
    // assertion alone cannot distinguish (the deadline path also observes one
    // request when the sleep lands on the deadline). The elapsed bound is the
    // discriminating assertion.
    expect(outcome.elapsed).toBeLessThan(750);
  });
});

describe('headless session store', () => {
  let dir: string;
  let prevDataDir: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'botmux-headless-store-'));
    prevDataDir = process.env.SESSION_DATA_DIR;
    process.env.SESSION_DATA_DIR = dir;
  });

  afterEach(() => {
    if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
    else process.env.SESSION_DATA_DIR = prevDataDir;
    rmSync(dir, { recursive: true, force: true });
  });

  it('uses stable hl/headless ids and reads by id or session id', () => {
    const id = newHeadlessId();
    expect(id.startsWith('hl_')).toBe(true);
    expect(isHeadlessId(id)).toBe(true);
    expect(isHeadlessId('hl_../x')).toBe(false);
    expect(isHeadlessChatId(headlessChatId(id))).toBe(true);
    expect(isHttpVirtualSession(headlessChatId(id))).toBe(true);

    const record = createHeadlessRecord({
      id,
      sessionId: 'session-1',
      larkAppId: 'app_1',
      title: 'Headless',
      workingDir: dir,
      model: 'gpt-5.6-terra',
      reasoningEffort: 'high',
    });
    saveHeadlessSession(record);

    expect(readHeadlessSession(id)).toMatchObject({
      id,
      sessionId: 'session-1',
      model: 'gpt-5.6-terra',
      reasoningEffort: 'high',
    });
    expect(readHeadlessSession('session-1')?.id).toBe(id);
  });
});
