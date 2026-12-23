/**
 * Real dsh-runner web-transport regression: a first turn that ends canceled or
 * errored with no model output must still publish the native session (thread
 * marker), and committing firstTurn means the next turn does not repeat the
 * identity preamble. Spawns the actual runner against an in-process fake DSH
 * API Gateway (HTTP /connect + WS /api/remote.mux).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import { spawnTsScript } from './helpers/ts-runner.js';

const RUNNER_PATH = resolve('src/dsh-runner.ts');
const CONTROL_PREFIX = '::botmux-dsh:';

function resolve(p: string): string {
  return join(process.cwd(), p);
}

function makeFrame(content: string): string {
  return `${CONTROL_PREFIX}${Buffer.from(JSON.stringify({ type: 'message', content }), 'utf8').toString('base64')}\n`;
}

function parseMarkers(stdout: string): Array<{ kind: string; payload: any }> {
  const markers: Array<{ kind: string; payload: any }> = [];
  const re = /\x1b\]777;botmux:([a-z][a-z0-9_-]*):([A-Za-z0-9+/=]+)\x07/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(stdout))) {
    markers.push({ kind: m[1], payload: JSON.parse(Buffer.from(m[2], 'base64').toString('utf8')) });
  }
  return markers;
}

async function waitFor(get: () => boolean, timeout = 20_000, label = 'condition'): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (get()) return;
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error(`timed out waiting for ${label}`);
}

interface FakeGateway {
  url: string;
  close: () => Promise<void>;
  prompts: string[];
  setTerminal: (kind: TerminalKind) => void;
}

type TerminalKind = 'aborted' | 'error' | 'completed' | 'queued-cancel' | 'stall';

function startFakeGateway(cwd: string, nativeSessionId = 'session-web-session'): Promise<FakeGateway> {
  const journal: Array<{ type: 'event'; event: Record<string, unknown> }> = [];
  let seq = 0;
  let terminal: TerminalKind = 'aborted';
  const prompts: string[] = [];
  const peers = new Set<WebSocket>();

  const append = (type: string, data: Record<string, unknown>) => {
    const ev = { seq: seq++, type, data };
    journal.push({ type: 'event', event: ev });
    for (const peer of peers) {
      peer.send(JSON.stringify({ type: 'item', streamId: (peer as any).streamId, value: { type: 'event', event: ev } }));
    }
  };

  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/connect') {
      res.writeHead(302, { location: './api/remote.mux', 'set-cookie': 'dsh-test=peer; HttpOnly' }).end();
      return;
    }
    if (req.method === 'POST' && url.pathname.startsWith('/api/')) {
      let raw = '';
      req.on('data', c => { raw += c; });
      req.on('end', () => {
        const body = JSON.parse(raw);
        const endpoint = body.method as string;
        const request = body.payload?.args?.request ?? {};
        let value: unknown = {};
        if (endpoint === 'session/state') value = { cursor: journal.length - 1, active: true };
        else if (endpoint === 'session/projections') value = { values: { workingDirectory: cwd } };
        else if (endpoint === 'models/catalog') value = { default: undefined };
        else if (endpoint === 'session/events') {
          value = { cursor: request.throughSeq ?? journal.length - 1, records: journal };
        } else if (endpoint === 'session/prompt') {
          const text = request.content?.[0]?.text ?? '';
          prompts.push(text);
          const rpcId = request.requestId as string;
          // Deliver the terminal turn after the unary response is in flight.
          setImmediate(() => {
            if (terminal === 'queued-cancel') {
              // Insert our input, then remove it from the queue as canceled with
              // NO durable user/message: the model never ran the first prompt.
              append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [{ id: 'q-0', source: { rpcId } }] });
              append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' });
              return;
            }
            append('user/message', { id: `m-${seq}`, source: { rpcId } });
            if (terminal === 'stall') {
              // Durable acceptance, then no further output; the runner timeout ends it.
              return;
            }
            if (terminal === 'completed') {
              append('assistant/message', { message: { content: [{ type: 'text', text: 'ok' }] } });
              append('turn/end', { turn: 1, reason: { kind: 'completed' } });
            } else {
              append('turn/end', { turn: 1, reason: { kind: terminal } });
            }
          });
          value = { accepted: true };
        }
        res.end(JSON.stringify({ rpcId: body.rpcId, result: { ok: true, value } }));
      });
      return;
    }
    res.writeHead(404).end();
  });

  const wss = new WebSocketServer({ server, path: '/api/remote.mux' });
  wss.on('connection', peer => {
    peers.add(peer);
    peer.on('message', data => {
      const frame = JSON.parse(data.toString());
      if (frame.type === 'open' && frame.endpoint === 'session/follow') {
        (peer as any).streamId = frame.streamId;
        peer.send(JSON.stringify({
          type: 'item', streamId: frame.streamId,
          value: { type: 'snapshot', header: { id: nativeSessionId }, cursor: journal.length - 1, records: journal.slice(-2) },
        }));
      }
    });
    peer.on('close', () => peers.delete(peer));
  });

  return new Promise(resolveReady => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      resolveReady({
        url: `http://127.0.0.1:${port}/`,
        prompts,
        setTerminal: k => { terminal = k; },
        close: () => new Promise<void>(resolveClose => {
          for (const p of peers) p.terminate();
          wss.close(() => server.close(() => resolveClose()));
        }),
      });
    });
  });
}

interface Spawned {
  child: ReturnType<typeof spawnTsScript>;
  stdout: string;
  stderr: string;
}

function spawnWebRunner(home: string, gatewayUrl: string, tokenFile: string, extraArgs: string[] = [], botSessionId = 'web-session'): Spawned {
  const child = spawnTsScript(RUNNER_PATH, [
    '--session-id', botSessionId,
    '--web-gateway', gatewayUrl,
    '--web-token-file', tokenFile,
    '--cwd', home,
    '--bot-name', 'WebTestBot',
    ...extraArgs,
  ], {
    cwd: process.cwd(),
    env: { ...process.env, HOME: home, DSH_HOME: join(home, '.dsh') },
  });
  const h: Spawned = { child, stdout: '', stderr: '' };
  child.stdout!.setEncoding('utf8');
  child.stderr!.setEncoding('utf8');
  child.stdout!.on('data', d => { h.stdout += d; });
  child.stderr!.on('data', d => { h.stderr += d; });
  return h;
}

describe('dsh-runner web first-turn terminal identity', () => {
  const homes: string[] = [];
  const gateways: FakeGateway[] = [];
  const children: Spawned[] = [];

  afterEach(async () => {
    for (const h of children) {
      try { h.child.kill('SIGKILL'); } catch { /* gone */ }
    }
    for (const g of gateways) await g.close().catch(() => undefined);
    for (const home of homes) rmSync(home, { recursive: true, force: true });
  });

  it.each(['aborted', 'error'] as const)('publishes the thread marker on a no-output first turn ending %s', async terminalKind => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-web-runner-'));
    homes.push(home);
    const tokenFile = join(home, 'token');
    writeFileSync(tokenFile, 'A'.repeat(43), { mode: 0o600 });
    const gw = await startFakeGateway(home);
    gw.setTerminal(terminalKind);
    gateways.push(gw);

    const h = spawnWebRunner(home, gw.url, tokenFile);
    children.push(h);
    await waitFor(() => parseMarkers(h.stdout).some(m => m.kind === 'process_ready'), 20_000, 'process_ready');

    h.child.stdin!.write(makeFrame('first turn'));
    await waitFor(() => parseMarkers(h.stdout).some(m => m.kind === 'final'), 25_000, 'first final');

    const markers = parseMarkers(h.stdout);
    const thread = markers.filter(m => m.kind === 'thread');
    expect(thread.length, `stderr: ${h.stderr.slice(-500)}; stdout: ${h.stdout.slice(-500)}`).toBeGreaterThanOrEqual(1);
    expect(thread[0].payload.threadId).toBe('session-web-session');
    const finals = markers.filter(m => m.kind === 'final');
    expect(finals[0].payload.errorCode).toBe(terminalKind === 'aborted' ? 'cancelled' : 'execution_failed');
  }, 60_000);

  it('does not repeat the identity preamble on the second turn after a canceled first turn', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-web-runner-'));
    homes.push(home);
    const tokenFile = join(home, 'token');
    writeFileSync(tokenFile, 'A'.repeat(43), { mode: 0o600 });
    const gw = await startFakeGateway(home);
    gw.setTerminal('aborted');
    gateways.push(gw);

    const h = spawnWebRunner(home, gw.url, tokenFile);
    children.push(h);
    await waitFor(() => parseMarkers(h.stdout).some(m => m.kind === 'process_ready'), 20_000, 'process_ready');

    h.child.stdin!.write(makeFrame('first'));
    await waitFor(() => parseMarkers(h.stdout).filter(m => m.kind === 'final').length >= 1, 25_000, 'first final');

    // Second turn completes normally.
    gw.setTerminal('completed');
    h.child.stdin!.write(makeFrame('second'));
    await waitFor(() => parseMarkers(h.stdout).filter(m => m.kind === 'final').length >= 2, 25_000, 'second final');

    expect(gw.prompts.length).toBeGreaterThanOrEqual(2);
    expect(gw.prompts[0]).toContain('botmux_identity');
    expect(gw.prompts[1]).not.toContain('botmux_identity');
  }, 60_000);

  it('keeps the preamble for the next turn when the first queued input is canceled before user/message', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-web-runner-'));
    homes.push(home);
    const tokenFile = join(home, 'token');
    writeFileSync(tokenFile, 'A'.repeat(43), { mode: 0o600 });
    const gw = await startFakeGateway(home);
    gw.setTerminal('queued-cancel');
    gateways.push(gw);

    const h = spawnWebRunner(home, gw.url, tokenFile);
    children.push(h);
    await waitFor(() => parseMarkers(h.stdout).some(m => m.kind === 'process_ready'), 20_000, 'process_ready');

    h.child.stdin!.write(makeFrame('queued-first'));
    await waitFor(() => parseMarkers(h.stdout).filter(m => m.kind === 'final').length >= 1, 25_000, 'canceled final');
    // Identity is still published for the existing session.
    expect(parseMarkers(h.stdout).filter(m => m.kind === 'thread').length).toBeGreaterThanOrEqual(1);

    // Second turn runs; the preamble must be resent because the first never ran.
    gw.setTerminal('completed');
    h.child.stdin!.write(makeFrame('second'));
    await waitFor(() => parseMarkers(h.stdout).filter(m => m.kind === 'final').length >= 2, 25_000, 'second final');

    expect(gw.prompts.length).toBeGreaterThanOrEqual(2);
    expect(gw.prompts[0]).toContain('botmux_identity');
    expect(gw.prompts[1]).toContain('botmux_identity');
  }, 60_000);

  it('publishes the thread when durable user/message is followed by a turn timeout', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-web-runner-'));
    homes.push(home);
    const tokenFile = join(home, 'token');
    writeFileSync(tokenFile, 'A'.repeat(43), { mode: 0o600 });
    const gw = await startFakeGateway(home);
    gw.setTerminal('stall');
    gateways.push(gw);

    const h = spawnWebRunner(home, gw.url, tokenFile, ['--turn-timeout-ms', '1000']);
    children.push(h);
    await waitFor(() => parseMarkers(h.stdout).some(m => m.kind === 'process_ready'), 20_000, 'process_ready');

    h.child.stdin!.write(makeFrame('stalled'));
    await waitFor(() => parseMarkers(h.stdout).filter(m => m.kind === 'final').length >= 1, 25_000, 'timeout final');

    const markers = parseMarkers(h.stdout);
    expect(markers.filter(m => m.kind === 'thread').length, `stdout: ${h.stdout.slice(-800)}`).toBeGreaterThanOrEqual(1);
  }, 60_000);

  it('resends the preamble after a restart when the first turn was only queued-canceled', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-web-runner-'));
    homes.push(home);
    const tokenFile = join(home, 'token');
    writeFileSync(tokenFile, 'A'.repeat(43), { mode: 0o600 });
    // Unique id keeps this case's durable preamble marker isolated from the
    // other cases sharing the per-file fenced SESSION_DATA_DIR.
    const botSessionId = `restart-${Math.random().toString(36).slice(2, 10)}`;
    const nativeSessionId = `session-${botSessionId}`;
    const gw = await startFakeGateway(home, nativeSessionId);
    gw.setTerminal('queued-cancel');
    gateways.push(gw);

    // Process A: fresh start, first turn queued-then-canceled (no user/message).
    const a = spawnWebRunner(home, gw.url, tokenFile, [], botSessionId);
    children.push(a);
    await waitFor(() => parseMarkers(a.stdout).some(m => m.kind === 'process_ready'), 20_000, 'A ready');
    a.child.stdin!.write(makeFrame('queued-first'));
    await waitFor(() => parseMarkers(a.stdout).filter(m => m.kind === 'final').length >= 1, 25_000, 'A canceled final');
    a.child.kill('SIGKILL');
    await new Promise(r => setTimeout(r, 300));

    // Process B: resumes the same native session after a restart.
    gw.setTerminal('completed');
    const b = spawnWebRunner(home, gw.url, tokenFile, ['--resume', '--resume-session-id', nativeSessionId], botSessionId);
    children.push(b);
    await waitFor(() => parseMarkers(b.stdout).some(m => m.kind === 'process_ready'), 20_000, 'B ready');
    b.child.stdin!.write(makeFrame('after-restart'));
    await waitFor(() => parseMarkers(b.stdout).filter(m => m.kind === 'final').length >= 1, 25_000, 'B final');

    // B's prompt is the gateway's last received prompt; the preamble must be
    // present because A never durably accepted its first turn.
    const lastPrompt = gw.prompts[gw.prompts.length - 1] ?? '';
    expect(lastPrompt, `prompts=${gw.prompts.length}`).toContain('botmux_identity');
  }, 90_000);
});
