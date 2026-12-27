import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket as ServerWebSocket } from 'ws';
import { WebSocket } from './helpers/node-ws.js';
import type { IDisposable, IPty, IPtyExitEvent, PtySpawnOptions } from '../src/utils/pty.js';

interface FakePtyRecord {
  pty: FakePty;
  file: string;
  args: string[];
  options: PtySpawnOptions;
}

class FakePty implements IPty {
  readonly pid: number;
  readonly writes: Array<string | Buffer> = [];
  readonly kills: Array<NodeJS.Signals | number | undefined> = [];
  readonly resizes: Array<{ cols: number; rows: number }> = [];
  writeError: Error | null = null;
  autoExitOnSignal: NodeJS.Signals | null = null;
  private dataCbs = new Set<(data: Buffer) => void>();
  private exitCbs = new Set<(event: IPtyExitEvent) => void>();
  private exitEmitted = false;

  constructor(pid: number) {
    this.pid = pid;
  }

  write(data: string | Uint8Array): void {
    if (this.writeError) throw this.writeError;
    this.writes.push(typeof data === 'string' ? data : Buffer.from(data));
  }

  resize(cols: number, rows: number): void {
    this.resizes.push({ cols, rows });
  }

  kill(signal?: NodeJS.Signals | number): void {
    this.kills.push(signal);
    if (this.autoExitOnSignal && signal === this.autoExitOnSignal) {
      queueMicrotask(() => this.emitExit(0, 1));
    }
  }

  pause(): void { /* no-op */ }
  resume(): void { /* no-op */ }

  onData(cb: (data: any) => void): IDisposable {
    this.dataCbs.add(cb);
    return { dispose: () => { this.dataCbs.delete(cb); } };
  }

  onExit(cb: (event: IPtyExitEvent) => void): IDisposable {
    this.exitCbs.add(cb);
    return { dispose: () => { this.exitCbs.delete(cb); } };
  }

  emitData(chunk: string | Buffer): void {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    for (const cb of [...this.dataCbs]) cb(buf);
  }

  emitExit(exitCode = 0, signal = 0): void {
    if (this.exitEmitted) return;
    this.exitEmitted = true;
    for (const cb of [...this.exitCbs]) cb({ exitCode, signal });
  }
}

let nextFakePid = 40_000;
const spawnedPtys: FakePtyRecord[] = [];
const spawnMock = vi.fn((file: string, args: string[], options: PtySpawnOptions): IPty => {
  const fake = new FakePty(nextFakePid++);
  spawnedPtys.push({ pty: fake, file, args, options });
  return fake;
});
const nudgeReadMock = vi.fn();

vi.mock('../src/utils/pty.js', () => ({
  spawn: (file: string, args: string[], options: PtySpawnOptions) => spawnMock(file, args, options),
  nudgeRead: (term: IPty) => nudgeReadMock(term),
}));

import { createHostTerminalManager, type HostTerminalManager } from '../src/dashboard/host-terminal.js';

const TOKEN = 'hardening-admin-token-0123456789';
const COOKIE = `botmux_dashboard_token=${TOKEN}`;

interface Harness {
  server: Server;
  mgr: HostTerminalManager;
  base: string;
  wsBase: string;
}

const activeHarnesses: Harness[] = [];
const openSockets: Array<InstanceType<typeof WebSocket>> = [];
const tempDirs: string[] = [];
let savedPath: string | undefined;

function startHarness(opts: {
  killGraceMs?: number;
  fixedSizePollMs?: number;
  isLegacyManagementRequest?: (req: IncomingMessage) => boolean;
} = {}): Promise<Harness> {
  const mgr = createHostTerminalManager({
    getActiveToken: () => TOKEN,
    loginShell: '/bin/sh',
    killGraceMs: opts.killGraceMs ?? 60,
    fixedSizePollMs: opts.fixedSizePollMs ?? 100_000,
    isLegacyManagementRequest: opts.isLegacyManagementRequest ?? ((req) => {
      const cookie = req.headers.cookie ?? '';
      return cookie.includes(`botmux_dashboard_token=${TOKEN}`);
    }),
  });
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (mgr.handleHttp(req, res, url)) return;
    res.writeHead(404);
    res.end('not_found');
  });
  server.on('upgrade', (req, socket, head) => {
    if (mgr.handleUpgrade(req, socket, head)) return;
    socket.destroy();
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      const h: Harness = {
        server,
        mgr,
        base: `http://127.0.0.1:${port}`,
        wsBase: `ws://127.0.0.1:${port}`,
      };
      activeHarnesses.push(h);
      resolve(h);
    });
  });
}

async function httpJson(base: string, method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

async function createTerminal(h: Harness, target: unknown = { kind: 'shell' }): Promise<{ status: number; json: any }> {
  return httpJson(h.base, 'POST', '/api/host-terminal', { target });
}

interface TestClient {
  ws: InstanceType<typeof WebSocket>;
  controls: any[];
  binaryChunks: Buffer[];
  opened: () => Promise<void>;
  closed: () => Promise<void>;
  waitFor: (pred: () => boolean, label: string, timeoutMs?: number) => Promise<void>;
  close: () => void;
}

function connectClient(url: string, headers: Record<string, string> = { cookie: COOKIE }): TestClient {
  const ws = new WebSocket(url, { headers });
  openSockets.push(ws);
  const controls: any[] = [];
  const binaryChunks: Buffer[] = [];
  let isClosed = false;
  const closeWaiters: Array<() => void> = [];
  ws.on('message', (raw: Buffer, isBinary: boolean) => {
    if (isBinary) binaryChunks.push(Buffer.from(raw));
    else controls.push(JSON.parse(String(raw)));
  });
  ws.on('close', () => {
    isClosed = true;
    for (const fn of closeWaiters.splice(0)) fn();
  });
  return {
    ws,
    controls,
    binaryChunks,
    opened: () => new Promise<void>((resolve, reject) => {
      if (ws.readyState === WebSocket.OPEN) return resolve();
      ws.once('open', () => resolve());
      ws.once('error', reject);
      setTimeout(() => reject(new Error('ws open timeout')), 5_000);
    }),
    closed: () => new Promise<void>((resolve) => {
      if (isClosed) return resolve();
      closeWaiters.push(resolve);
    }),
    waitFor: async (pred, label, timeoutMs = 5_000) => {
      const deadline = Date.now() + timeoutMs;
      while (!pred()) {
        if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`);
        await new Promise(r => setTimeout(r, 15));
      }
    },
    close: () => { try { ws.close(); } catch { /* ignore */ } },
  };
}

function wsOutcome(url: string, headers: Record<string, string>): Promise<string> {
  const ws = new WebSocket(url, { headers });
  openSockets.push(ws);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (outcome: string) => {
      if (settled) return;
      settled = true;
      try { ws.close(); } catch { /* ignore */ }
      resolve(outcome);
    };
    ws.once('open', () => finish('open'));
    ws.once('error', () => finish('error'));
    ws.once('close', () => finish('close'));
    setTimeout(() => finish('timeout'), 3_000);
  });
}

async function waitUntil(pred: () => boolean | Promise<boolean>, label: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await pred())) {
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`);
    await new Promise(r => setTimeout(r, 15));
  }
}

/**
 * 在临时 PATH 目录安装可控的假 tmux 可执行脚本，用于在 Bun 与 Vitest 两个引擎下
 * 确定性模拟慢速 resolveSpawn 与阻塞中的 resize-window 屏障，无外部 tmux 依赖。
 */
function installFakeTmux(): {
  holdHasSession: () => void;
  releaseHasSession: () => void;
  holdResize: () => void;
  releaseResize: () => void;
  hasSessionCount: () => number;
  resizeStarted: () => boolean;
} {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-fake-tmux-'));
  tempDirs.push(dir);
  const holdProbe = join(dir, 'hold-has-session');
  const holdResizeFile = join(dir, 'hold-resize');
  const resizeStartedFile = join(dir, 'resize-started');
  const probeLog = join(dir, 'has-session.log');
  const script = join(dir, 'tmux');
  writeFileSync(script, `#!/bin/sh
case " $* " in
  *' has-session '*)
    echo "1" >> '${probeLog}'
    while [ -f '${holdProbe}' ]; do sleep 0.02; done
    exit 0
    ;;
  *' display-message '*'#{pane_tty}'*)
    echo "/dev/null"
    exit 0
    ;;
  *' display-message '*)
    echo "@1 100 40 on"
    exit 0
    ;;
  *' resize-window '*)
    touch '${resizeStartedFile}'
    while [ -f '${holdResizeFile}' ]; do sleep 0.02; done
    exit 0
    ;;
  *)
    exit 0
    ;;
esac
`);
  chmodSync(script, 0o755);
  if (savedPath === undefined) savedPath = process.env.PATH ?? '';
  process.env.PATH = `${dir}:${process.env.PATH ?? ''}`;
  return {
    holdHasSession: () => writeFileSync(holdProbe, '1'),
    releaseHasSession: () => rmSync(holdProbe, { force: true }),
    holdResize: () => writeFileSync(holdResizeFile, '1'),
    releaseResize: () => rmSync(holdResizeFile, { force: true }),
    hasSessionCount: () => existsSync(probeLog)
      ? readFileSync(probeLog, 'utf8').trim().split('\n').filter(Boolean).length
      : 0,
    resizeStarted: () => existsSync(resizeStartedFile),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const ws of openSockets.splice(0)) {
    try { ws.terminate(); } catch { try { ws.close(); } catch { /* ignore */ } }
  }
  for (const h of activeHarnesses.splice(0)) {
    h.mgr.shutdown();
    h.server.close();
  }
  if (savedPath !== undefined) {
    process.env.PATH = savedPath;
    savedPath = undefined;
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
  spawnedPtys.length = 0;
  spawnMock.mockClear();
  nudgeReadMock.mockClear();
});

describe('host-terminal URL encoding and auth boundary hardening', () => {
  it('returns HTTP 400 bad_id on malformed percent-encoding in close route without throwing URIError', async () => {
    const h = await startHarness();
    const created = await createTerminal(h);
    expect(created.status).toBe(200);

    const bad = await httpJson(h.base, 'POST', '/api/host-terminal/%E0%A4%A/close');
    expect(bad.status).toBe(400);
    expect(bad.json).toEqual({ ok: false, error: 'bad_id' });

    // 畸形请求不得影响已有终端存活。
    const listed = await httpJson(h.base, 'GET', '/api/host-terminal');
    expect(listed.json.terminals).toHaveLength(1);
  });

  it('destroys socket without throwing URIError on malformed percent-encoding in WS upgrade', async () => {
    const h = await startHarness();
    await createTerminal(h);

    let destroyed = false;
    const fakeSocket = {
      destroy: () => { destroyed = true; },
    } as unknown as Duplex;
    const fakeReq = {
      url: '/host-terminal/%ZZ/ws',
      headers: { cookie: COOKIE },
      socket: fakeSocket,
    } as unknown as IncomingMessage;

    expect(() => h.mgr.handleUpgrade(fakeReq, fakeSocket, Buffer.alloc(0))).not.toThrow();
    expect(destroyed).toBe(true);
  });

  it('rejects opaque Origin: null case/whitespace/array variants even with valid cookie and legacy identity', async () => {
    const h = await startHarness();
    const created = await createTerminal(h);
    const id = created.json.terminal.id as string;

    for (const origin of ['null', 'NULL', '  Null  ', ['http://127.0.0.1:1', ' NULL ']]) {
      let destroyed = false;
      const fakeSocket = {
        destroy: () => { destroyed = true; },
      } as unknown as Duplex;
      const fakeReq = {
        url: `/host-terminal/${id}/ws`,
        headers: { cookie: COOKIE, origin },
        socket: fakeSocket,
      } as unknown as IncomingMessage;
      expect(h.mgr.handleUpgrade(fakeReq, fakeSocket, Buffer.alloc(0))).toBe(true);
      expect(destroyed, `origin=${JSON.stringify(origin)}`).toBe(true);
    }

    // 正常来源 + 合法管理 cookie 仍放行。
    expect(await wsOutcome(`${h.wsBase}/host-terminal/${id}/ws`, {
      cookie: COOKIE,
      origin: h.base,
    })).toBe('open');
  });

  it('rejects wrong-length or mismatched cookies via constant-time token verification', async () => {
    const h = await startHarness({
      // 模拟 cookie 不匹配时身份门同样返回 false，确保错误/不同长度 cookie 均被拒绝。
      isLegacyManagementRequest: (req) => req.headers.cookie === COOKIE,
    });
    const created = await createTerminal(h);
    const id = created.json.terminal.id as string;

    expect(await wsOutcome(`${h.wsBase}/host-terminal/${id}/ws`, {
      cookie: 'botmux_dashboard_token=short',
    })).not.toBe('open');
    expect(await wsOutcome(`${h.wsBase}/host-terminal/${id}/ws`, {
      cookie: `botmux_dashboard_token=${TOKEN.slice(0, -1)}X`,
    })).not.toBe('open');
    expect(await wsOutcome(`${h.wsBase}/host-terminal/${id}/ws`, {
      cookie: COOKIE,
    })).toBe('open');
  });
});

describe('host-terminal PTY lifecycle cleanup and shutdown race hardening', () => {
  it('sends SIGHUP on active close and escalates to SIGKILL when process ignores SIGHUP', async () => {
    const h = await startHarness({ killGraceMs: 40 });
    const created = await createTerminal(h);
    const id = created.json.terminal.id as string;
    const fakePty = spawnedPtys[0].pty;

    const closed = await httpJson(h.base, 'POST', `/api/host-terminal/${id}/close`);
    expect(closed.status).toBe(200);
    expect(fakePty.kills).toEqual(['SIGHUP']);

    await waitUntil(() => fakePty.kills.includes('SIGKILL'), 'SIGKILL escalation');
    expect(fakePty.kills).toEqual(['SIGHUP', 'SIGKILL']);
  });

  it('cancels SIGKILL escalation when process exits cleanly after SIGHUP', async () => {
    const h = await startHarness({ killGraceMs: 50 });
    const created = await createTerminal(h);
    const id = created.json.terminal.id as string;
    const fakePty = spawnedPtys[0].pty;
    fakePty.autoExitOnSignal = 'SIGHUP';

    const closed = await httpJson(h.base, 'POST', `/api/host-terminal/${id}/close`);
    expect(closed.status).toBe(200);
    expect(fakePty.kills).toEqual(['SIGHUP']);

    await new Promise(r => setTimeout(r, 120));
    expect(fakePty.kills).toEqual(['SIGHUP']);
  });

  it('does not send SIGHUP or SIGKILL when process exits on its own', async () => {
    const h = await startHarness({ killGraceMs: 40 });
    const created = await createTerminal(h);
    const id = created.json.terminal.id as string;
    const fakePty = spawnedPtys[0].pty;

    const c = connectClient(`${h.wsBase}/host-terminal/${id}/ws`);
    await c.opened();
    fakePty.emitExit(0, 0);
    await c.waitFor(() => c.controls.some(m => m.t === 'exit'), 'exit frame');
    await new Promise(r => setTimeout(r, 90));

    expect(fakePty.kills).toEqual([]);
    expect((await httpJson(h.base, 'GET', '/api/host-terminal')).json.terminals).toEqual([]);
  });

  it('does not spawn orphan PTY when shutdown() happens during async resolveSpawn', async () => {
    const fakeTmux = installFakeTmux();
    fakeTmux.holdHasSession();
    const h = await startHarness();

    const pendingCreate = createTerminal(h, { kind: 'tmux', session: 'demo' });
    await waitUntil(() => fakeTmux.hasSessionCount() >= 1, 'resolveSpawn entered has-session');

    h.mgr.shutdown();
    fakeTmux.releaseHasSession();

    const res = await pendingCreate;
    expect(res.status).toBe(503);
    expect(res.json).toEqual({ ok: false, error: 'shutting_down' });
    expect(spawnMock).not.toHaveBeenCalled();

    // 停服后再次创建也立即返回 503。
    const after = await createTerminal(h, { kind: 'shell' });
    expect(after.status).toBe(503);
    expect(after.json).toEqual({ ok: false, error: 'shutting_down' });
  });

  it('accounts for in-flight pendingCreates to prevent concurrent probe storm past MAX_TERMINALS', async () => {
    const fakeTmux = installFakeTmux();
    fakeTmux.holdHasSession();
    const h = await startHarness();

    const requests = Array.from({ length: 18 }, (_, i) =>
      createTerminal(h, { kind: 'tmux', session: `sess-${i}` }));

    await waitUntil(() => fakeTmux.hasSessionCount() >= 16, '16 probes in flight');
    // 多等片刻确认不会继续派生第 17/18 个探测子进程。
    await new Promise(r => setTimeout(r, 80));
    expect(fakeTmux.hasSessionCount()).toBe(16);

    fakeTmux.releaseHasSession();
    const results = await Promise.all(requests);
    expect(results.filter(r => r.status === 200)).toHaveLength(16);
    const rejected = results.filter(r => r.status === 429);
    expect(rejected).toHaveLength(2);
    expect(rejected.every(r => r.json.error === 'too_many_terminals')).toBe(true);
    expect(spawnMock).toHaveBeenCalledTimes(16);
  });
});

describe('host-terminal PTY write and WebSocket send fault isolation', () => {
  it.each([
    { label: 'binary input', send: (c: TestClient) => c.ws.send(Buffer.from('ls\r'), { binary: true }) },
    { label: 'json in', send: (c: TestClient) => c.ws.send(JSON.stringify({ t: 'in', d: Buffer.from('ls\r').toString('base64') })) },
    { label: 'json reply', send: (c: TestClient) => c.ws.send(JSON.stringify({ t: 'reply', data: '\x1b[?1;2c' })) },
  ])('isolates synchronous proc.write failure on $label and idempotently destroys terminal', async ({ send }) => {
    const h = await startHarness({ killGraceMs: 40 });
    const created = await createTerminal(h);
    const id = created.json.terminal.id as string;
    const fakePty = spawnedPtys[0].pty;

    const c = connectClient(`${h.wsBase}/host-terminal/${id}/ws`);
    await c.opened();
    await c.waitFor(() => c.controls.some(m => m.t === 'hello'), 'hello');

    fakePty.writeError = new Error('terminal is closed');
    send(c);

    await c.waitFor(() => c.controls.some(m => m.t === 'exit'), 'destroy exit control');
    expect((await httpJson(h.base, 'GET', '/api/host-terminal')).json.terminals).toEqual([]);
  });

  it('isolates synchronous proc.write failure inside managed queue without unhandledRejection', async () => {
    installFakeTmux();
    const h = await startHarness({ killGraceMs: 40 });
    const created = await createTerminal(h, { kind: 'tmux', session: 'bmx-managed-write' });
    expect(created.status).toBe(200);
    const id = created.json.terminal.id as string;
    const fakePty = spawnedPtys[0].pty;

    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => { rejections.push(reason); };
    process.on('unhandledRejection', onRejection);
    try {
      const c = connectClient(`${h.wsBase}/host-terminal/${id}/ws`);
      await c.opened();
      await c.waitFor(() => c.controls.some(m => m.t === 'hello'), 'hello');

      fakePty.writeError = new Error('terminal is closed');
      c.ws.send(Buffer.from('echo boom\r'), { binary: true });

      await c.waitFor(() => c.controls.some(m => m.t === 'exit'), 'managed destroy exit');
      await new Promise(r => setTimeout(r, 80));
      expect(rejections).toEqual([]);
      expect((await httpJson(h.base, 'GET', '/api/host-terminal')).json.terminals).toEqual([]);
    } finally {
      process.off('unhandledRejection', onRejection);
    }
  });

  it('isolates throwing ws.send so healthy clients still receive output and destroy completes cleanup', async () => {
    const h = await startHarness({ killGraceMs: 40 });
    const created = await createTerminal(h);
    const id = created.json.terminal.id as string;
    const fakePty = spawnedPtys[0].pty;

    let brokenServerWs: unknown = null;
    let failBrokenWs = false;
    const origSend = ServerWebSocket.prototype.send;
    vi.spyOn(ServerWebSocket.prototype, 'send').mockImplementation(function (this: any, data: any, ...rest: any[]) {
      if (!brokenServerWs && typeof data === 'string' && data.includes('"t":"hello"')) {
        brokenServerWs = this;
      }
      if (failBrokenWs && this === brokenServerWs) {
        throw new Error('simulated broken socket EPIPE');
      }
      return origSend.apply(this, [data, ...rest] as any);
    });

    const a = connectClient(`${h.wsBase}/host-terminal/${id}/ws`);
    await a.opened();
    await a.waitFor(() => a.controls.some(m => m.t === 'hello'), 'a hello');
    const b = connectClient(`${h.wsBase}/host-terminal/${id}/ws`);
    await b.opened();
    await b.waitFor(() => b.controls.some(m => m.t === 'hello'), 'b hello');
    expect(brokenServerWs).not.toBeNull();

    // 1) 广播阶段单端抛错：健康客户端 b 仍收到完整输出，坏端 a 被摘除。
    failBrokenWs = true;
    fakePty.emitData('HEALTHY_BROADCAST_OK');
    await b.waitFor(
      () => Buffer.concat(b.binaryChunks).toString('utf8').includes('HEALTHY_BROADCAST_OK'),
      'b receives broadcast despite a throwing',
    );
    await waitUntil(async () => {
      const listed = await httpJson(h.base, 'GET', '/api/host-terminal');
      return listed.json.terminals[0]?.clients === 1;
    }, 'broken client a detached');

    // 2) 重连一个会在 destroy 阶段抛错的新坏端 c，验证 destroy 仍完整通知 b、杀进程并清表。
    brokenServerWs = null;
    failBrokenWs = false;
    const c = connectClient(`${h.wsBase}/host-terminal/${id}/ws`);
    await c.opened();
    await c.waitFor(() => c.controls.some(m => m.t === 'hello'), 'c hello');
    expect(brokenServerWs).not.toBeNull();

    failBrokenWs = true;
    const closed = await httpJson(h.base, 'POST', `/api/host-terminal/${id}/close`);
    expect(closed.status).toBe(200);
    await b.waitFor(() => b.controls.some(m => m.t === 'exit'), 'b still receives exit during destroy');
    expect(fakePty.kills).toContain('SIGHUP');
    expect((await httpJson(h.base, 'GET', '/api/host-terminal')).json.terminals).toEqual([]);
  });
});

describe('host-terminal managed queue bounds, detach cleanup and client cap', () => {
  it('enforces managed input byte cap and releases disconnected client queued buffers on detach', async () => {
    const fakeTmux = installFakeTmux();
    const h = await startHarness();
    const created = await createTerminal(h, { kind: 'tmux', session: 'bmx-queue-cap' });
    expect(created.status).toBe(200);
    const id = created.json.terminal.id as string;
    const fakePty = spawnedPtys[0].pty;

    const a = connectClient(`${h.wsBase}/host-terminal/${id}/ws`);
    const b = connectClient(`${h.wsBase}/host-terminal/${id}/ws`);
    await Promise.all([a.opened(), b.opened()]);
    await Promise.all([
      a.waitFor(() => a.controls.some(m => m.t === 'hello'), 'a hello'),
      b.waitFor(() => b.controls.some(m => m.t === 'hello'), 'b hello'),
    ]);

    // 锁住 resize 屏障，使后续用户输入全部滞留在 managedOps 队列中。
    fakeTmux.holdResize();
    a.ws.send(JSON.stringify({ t: 'resize', cols: 80, rows: 24 }));
    await waitUntil(() => fakeTmux.resizeStarted(), 'managed resize barrier entered');

    // A 塞入 1.5 MiB（在 2 MiB 上限内，被接受）。
    const payloadA = Buffer.concat([Buffer.from('FROM_A_'), Buffer.alloc(1_500_000, 0x41)]);
    a.ws.send(payloadA, { binary: true });
    // 等待服务端处理完 A 的消息帧后再发 B 的超额帧。
    await new Promise(r => setTimeout(r, 80));

    // B 塞入 1 MiB（1.5M + 1.0M > 2 MiB，必须被队列上限丢弃）。
    const payloadBDropped = Buffer.concat([Buffer.from('B_DROPPED_'), Buffer.alloc(1_000_000, 0x42)]);
    b.ws.send(payloadBDropped, { binary: true });
    await new Promise(r => setTimeout(r, 80));

    // A 断开连接：detach() 必须立刻清理 A 滞留在 managedOps 中的 1.5 MiB 缓冲并归还字节预算。
    a.close();
    await waitUntil(async () => {
      const listed = await httpJson(h.base, 'GET', '/api/host-terminal');
      return listed.json.terminals[0]?.clients === 1;
    }, 'client a detached while barrier held');

    // A 释放预算后，B 再次发送 1 MiB 必须能够入队并最终送达 PTY。
    const payloadBAccepted = Buffer.concat([Buffer.from('B_AFTER_DETACH_'), Buffer.alloc(1_000_000, 0x43)]);
    b.ws.send(payloadBAccepted, { binary: true });
    await new Promise(r => setTimeout(r, 80));

    fakeTmux.releaseResize();
    await waitUntil(
      () => fakePty.writes.some(w => Buffer.isBuffer(w) && w.subarray(0, 15).toString('utf8') === 'B_AFTER_DETACH_'),
      'B payload after detach delivered to PTY',
    );

    const writtenPrefixes = fakePty.writes.map(w => (Buffer.isBuffer(w) ? w.subarray(0, 15).toString('utf8') : String(w).slice(0, 15)));
    expect(writtenPrefixes).toContain('B_AFTER_DETACH_');
    expect(writtenPrefixes.some(p => p.startsWith('FROM_A_'))).toBe(false);
    expect(writtenPrefixes.some(p => p.startsWith('B_DROPPED_'))).toBe(false);
  });

  it('caps managed queue entry count at MAX_MANAGED_OPS while barrier is held', async () => {
    const fakeTmux = installFakeTmux();
    const h = await startHarness();
    const created = await createTerminal(h, { kind: 'tmux', session: 'bmx-op-cap' });
    expect(created.status).toBe(200);
    const id = created.json.terminal.id as string;
    const fakePty = spawnedPtys[0].pty;

    const c = connectClient(`${h.wsBase}/host-terminal/${id}/ws`);
    await c.opened();
    await c.waitFor(() => c.controls.some(m => m.t === 'hello'), 'hello');

    fakeTmux.holdResize();
    c.ws.send(JSON.stringify({ t: 'resize', cols: 90, rows: 25 }));
    await waitUntil(() => fakeTmux.resizeStarted(), 'resize barrier entered');

    for (let i = 0; i < 540; i++) {
      c.ws.send(Buffer.from(`m${i}\n`), { binary: true });
    }
    await new Promise(r => setTimeout(r, 150));

    fakeTmux.releaseResize();
    await waitUntil(() => fakePty.writes.length >= 500, 'bounded queued inputs flushed');
    await new Promise(r => setTimeout(r, 100));

    expect(fakePty.writes.length).toBeLessThanOrEqual(512);
    expect(fakePty.writes.length).toBeGreaterThanOrEqual(500);
  });

  it('enforces MAX_CLIENTS_PER_TERMINAL (32) and allows new connection after one detaches', async () => {
    const h = await startHarness();
    const created = await createTerminal(h);
    const id = created.json.terminal.id as string;

    const connected: TestClient[] = [];
    for (let i = 0; i < 32; i++) {
      const c = connectClient(`${h.wsBase}/host-terminal/${id}/ws`);
      await c.opened();
      connected.push(c);
    }
    await waitUntil(async () => {
      const listed = await httpJson(h.base, 'GET', '/api/host-terminal');
      return listed.json.terminals[0]?.clients === 32;
    }, '32 connected clients');

    // 第 33 个连接必须被拒绝。
    expect(await wsOutcome(`${h.wsBase}/host-terminal/${id}/ws`, { cookie: COOKIE })).not.toBe('open');

    // 断开一个后释放名额，新连接恢复正常。
    connected[0].close();
    await waitUntil(async () => {
      const listed = await httpJson(h.base, 'GET', '/api/host-terminal');
      return listed.json.terminals[0]?.clients === 31;
    }, 'client count dropped to 31');

    expect(await wsOutcome(`${h.wsBase}/host-terminal/${id}/ws`, { cookie: COOKIE })).toBe('open');
  });
});
