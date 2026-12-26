import { createServer, type Server } from 'node:http';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cliAuthBind, verifyHmac } from '../src/dashboard/auth.js';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';

const SECRET = 'observe-integration-secret';

let server: Server | undefined;
let root: string | undefined;
afterEach(async () => {
  if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
  server = undefined;
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

describe('botmux observe real daemon IPC', () => {
  it('discovers a daemon, authenticates the loopback request, and prints canonical JSON', async () => {
    root = mkdtempSync(join(tmpdir(), 'botmux-observe-e2e-'));
    const home = join(root, 'home');
    const dataDir = join(root, 'data');
    const configDir = join(home, '.botmux');
    const registryDir = join(dataDir, 'dashboard-daemons');
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    mkdirSync(registryDir, { recursive: true });
    const secretPath = join(configDir, '.dashboard-secret');
    writeFileSync(secretPath, SECRET, { mode: 0o600 });
    chmodSync(secretPath, 0o600);

    let authenticated = false;
    server = createServer((req, res) => {
      const port = (server!.address() as { port: number }).port;
      const pathname = new URL(req.url ?? '/', `http://127.0.0.1:${port}`).pathname;
      const attempt = {
        ts: String(req.headers['x-botmux-cli-ts'] ?? ''),
        nonce: String(req.headers['x-botmux-cli-nonce'] ?? ''),
        sig: String(req.headers['x-botmux-cli-auth'] ?? ''),
      };
      authenticated = verifyHmac(
        SECRET,
        attempt,
        req.socket.remoteAddress ?? '',
        cliAuthBind(req.method ?? 'GET', pathname, port),
      ).ok;
      if (!authenticated) {
        res.writeHead(401).end('unauthorized');
        return;
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ sessions: [{
        sessionId: 'session-live-1',
        larkAppId: 'cli_observe_e2e',
        chatId: 'oc_observe',
        rootMessageId: 'om_observe',
        scope: 'thread',
        botName: 'observe-e2e',
        cliId: 'codex',
        runtimeId: 'codex',
        runtimeDisplayName: 'Codex',
        backendType: 'tmux',
        workerPid: 4242,
        adopt: false,
        status: 'working',
        queued: false,
        workingDir: '/workspace/demo',
      }] }));
    });
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject);
      server!.listen(0, '127.0.0.1', resolve);
    });
    const port = (server.address() as { port: number }).port;
    writeFileSync(join(registryDir, 'cli_observe_e2e.json'), JSON.stringify({
      larkAppId: 'cli_observe_e2e',
      ipcPort: port,
      pid: process.pid,
      lastHeartbeat: Date.now(),
    }));

    const child = spawnTsEvalWithRepoImports(
      `import { runObserveCommand } from './src/cli/observe-command.js';
       process.exitCode = await runObserveCommand(['--lark-app', 'cli_observe_e2e']);`,
      {
        cwd: process.cwd(),
        env: { ...process.env, HOME: home, SESSION_DATA_DIR: dataDir },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout!.setEncoding('utf8');
    child.stderr!.setEncoding('utf8');
    child.stdout!.on('data', chunk => { stdout += chunk; });
    child.stderr!.on('data', chunk => { stderr += chunk; });
    const status = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });

    expect(status, stderr).toBe(0);
    const snapshot = JSON.parse(stdout);
    expect(authenticated).toBe(true);
    expect(snapshot.daemons).toHaveLength(1);
    expect(snapshot.daemons[0].probe).toEqual({
      status: 'ok',
      source: 'daemon-ipc',
      larkAppId: 'cli_observe_e2e',
    });
    expect(snapshot.daemons[0].sessions[0]).toEqual(expect.objectContaining({
      schemaVersion: 1,
      identity: expect.objectContaining({ sessionId: 'session-live-1' }),
      cli: expect.objectContaining({ id: 'codex' }),
      backend: expect.objectContaining({ type: 'tmux', workerPid: 4242 }),
      liveness: 'alive',
      turn: 'working',
      phase: 'unknown',
      queued: false,
    }));

    process.stdout.write(`OBSERVE_CLI_TRANSCRIPT ${JSON.stringify(snapshot)}\n`);
  });
  it('prints the daemon-computed context block for a single-session probe, and none for a listing', async () => {
    root = mkdtempSync(join(tmpdir(), 'botmux-observe-ctx-'));
    const home = join(root, 'home');
    const dataDir = join(root, 'data');
    const configDir = join(home, '.botmux');
    const registryDir = join(dataDir, 'dashboard-daemons');
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    mkdirSync(registryDir, { recursive: true });
    const secretPath = join(configDir, '.dashboard-secret');
    writeFileSync(secretPath, SECRET, { mode: 0o600 });
    chmodSync(secretPath, 0o600);

    const measured = {
      usedTokens: 161_240, windowTokens: 1_000_000, compactions: 2,
      measuredAt: 1_790_000_000_000, source: 'claude-transcript',
    };
    const baseRow = {
      sessionId: 'session-ctx-1', larkAppId: 'cli_observe_ctx', chatId: 'oc_observe', rootMessageId: 'om_observe',
      scope: 'thread', botName: 'observe-ctx', cliId: 'claude-code', backendType: 'tmux', adopt: false,
      status: 'idle', queued: false, workingDir: '/workspace/demo',
    };
    // Mirrors the daemon: the bulk listing skips transcript scans, the
    // single-session route computes the block.
    server = createServer((req, res) => {
      const port = (server!.address() as { port: number }).port;
      const pathname = new URL(req.url ?? '/', `http://127.0.0.1:${port}`).pathname;
      const ok = verifyHmac(
        SECRET,
        {
          ts: String(req.headers['x-botmux-cli-ts'] ?? ''),
          nonce: String(req.headers['x-botmux-cli-nonce'] ?? ''),
          sig: String(req.headers['x-botmux-cli-auth'] ?? ''),
        },
        req.socket.remoteAddress ?? '',
        cliAuthBind(req.method ?? 'GET', pathname, port),
      ).ok;
      if (!ok) { res.writeHead(401).end('unauthorized'); return; }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(pathname === '/api/sessions'
        ? { sessions: [baseRow] }
        : { session: { ...baseRow, contextUsage: measured } }));
    });
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject);
      server!.listen(0, '127.0.0.1', resolve);
    });
    const port = (server.address() as { port: number }).port;
    writeFileSync(join(registryDir, 'cli_observe_ctx.json'), JSON.stringify({
      larkAppId: 'cli_observe_ctx', ipcPort: port, pid: process.pid, lastHeartbeat: Date.now(),
    }));

    const run = async (args: string[]) => {
      const child = spawnTsEvalWithRepoImports(
        `import { runObserveCommand } from './src/cli/observe-command.js';
         process.exitCode = await runObserveCommand(${JSON.stringify(args)});`,
        { cwd: process.cwd(), env: { ...process.env, HOME: home, SESSION_DATA_DIR: dataDir }, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let stdout = '';
      let stderr = '';
      child.stdout!.setEncoding('utf8');
      child.stderr!.setEncoding('utf8');
      child.stdout!.on('data', chunk => { stdout += chunk; });
      child.stderr!.on('data', chunk => { stderr += chunk; });
      const status = await new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      });
      expect(status, stderr).toBe(0);
      return JSON.parse(stdout);
    };

    const single = await run(['--session', 'session-ctx-1', '--lark-app', 'cli_observe_ctx']);
    expect(single.context).toEqual(measured);

    const listing = await run(['--lark-app', 'cli_observe_ctx']);
    expect(listing.daemons[0].sessions[0]).not.toHaveProperty('context');
  });

  it('prints ratio-only Qoder context (percentUsed) and credits on single-session probe over real IPC', async () => {
    root = mkdtempSync(join(tmpdir(), 'botmux-observe-qoder-'));
    const home = join(root, 'home');
    const dataDir = join(root, 'data');
    const configDir = join(home, '.botmux');
    const registryDir = join(dataDir, 'dashboard-daemons');
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    mkdirSync(registryDir, { recursive: true });
    const secretPath = join(configDir, '.dashboard-secret');
    writeFileSync(secretPath, SECRET, { mode: 0o600 });
    chmodSync(secretPath, 0o600);

    const ratioContext = {
      usedTokens: 0, windowTokens: null, percentUsed: 12, compactions: null,
      measuredAt: 1_790_000_000_000, source: 'qoder-jsonl',
    };
    const baseRow = {
      sessionId: 'session-qoder-1', larkAppId: 'cli_observe_qoder', chatId: 'oc_observe', rootMessageId: 'om_observe',
      scope: 'thread', botName: 'observe-qoder', cliId: 'qodercli', backendType: 'tmux', adopt: false,
      status: 'idle', queued: false, workingDir: '/workspace/demo',
    };
    server = createServer((req, res) => {
      const port = (server!.address() as { port: number }).port;
      const pathname = new URL(req.url ?? '/', `http://127.0.0.1:${port}`).pathname;
      const ok = verifyHmac(
        SECRET,
        {
          ts: String(req.headers['x-botmux-cli-ts'] ?? ''),
          nonce: String(req.headers['x-botmux-cli-nonce'] ?? ''),
          sig: String(req.headers['x-botmux-cli-auth'] ?? ''),
        },
        req.socket.remoteAddress ?? '',
        cliAuthBind(req.method ?? 'GET', pathname, port),
      ).ok;
      if (!ok) { res.writeHead(401).end('unauthorized'); return; }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(pathname === '/api/sessions'
        ? { sessions: [baseRow] }
        : { session: { ...baseRow, contextUsage: ratioContext, credits: 2.81 } }));
    });
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject);
      server!.listen(0, '127.0.0.1', resolve);
    });
    const port = (server.address() as { port: number }).port;
    writeFileSync(join(registryDir, 'cli_observe_qoder.json'), JSON.stringify({
      larkAppId: 'cli_observe_qoder', ipcPort: port, pid: process.pid, lastHeartbeat: Date.now(),
    }));

    const run = async (args: string[]) => {
      const child = spawnTsEvalWithRepoImports(
        `import { runObserveCommand } from './src/cli/observe-command.js';
         process.exitCode = await runObserveCommand(${JSON.stringify(args)});`,
        { cwd: process.cwd(), env: { ...process.env, HOME: home, SESSION_DATA_DIR: dataDir }, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let stdout = '';
      let stderr = '';
      child.stdout!.setEncoding('utf8');
      child.stderr!.setEncoding('utf8');
      child.stdout!.on('data', chunk => { stdout += chunk; });
      child.stderr!.on('data', chunk => { stderr += chunk; });
      const status = await new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      });
      expect(status, stderr).toBe(0);
      return JSON.parse(stdout);
    };

    const single = await run(['--session', 'session-qoder-1', '--lark-app', 'cli_observe_qoder']);
    expect(single.context).toEqual(ratioContext);
    expect(single.credits).toBe(2.81);

    const listing = await run(['--lark-app', 'cli_observe_qoder']);
    expect(listing.daemons[0].sessions[0]).not.toHaveProperty('context');
    expect(listing.daemons[0].sessions[0]).not.toHaveProperty('credits');
  });
});

describe('botmux observe task block and active filter over real daemon IPC', () => {
  it('leaves the default listing unchanged and adds task + filtering only on request', async () => {
    root = mkdtempSync(join(tmpdir(), 'botmux-observe-task-'));
    const home = join(root, 'home');
    const dataDir = join(root, 'data');
    const configDir = join(home, '.botmux');
    const registryDir = join(dataDir, 'dashboard-daemons');
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    mkdirSync(registryDir, { recursive: true });
    const secretPath = join(configDir, '.dashboard-secret');
    writeFileSync(secretPath, SECRET, { mode: 0o600 });
    chmodSync(secretPath, 0o600);

    const now = Date.now();
    const HOUR = 60 * 60_000;
    const base = {
      larkAppId: 'cli_observe_task', chatId: 'oc_observe', rootMessageId: 'om_observe', scope: 'thread',
      botName: 'observe-task', cliId: 'claude-code', backendType: 'tmux', adopt: false, queued: false,
    };
    const interrupted = {
      ...base, sessionId: 'unstarted', status: 'idle', lastMessageAt: now - 2 * 60_000,
      lastTurn: {
        turnId: 'unstarted-turn', outcome: 'interrupted', at: now - 60_000,
        errorCode: 'no_transcript_start', detail: 'Provider API authentication failed (HTTP 401)',
      },
    };
    const rows = [
      { ...base, sessionId: 'running', status: 'working', workerPid: 11, busySinceAt: now - 5 * 60_000, lastMessageAt: now - 5 * 60_000 },
      { ...base, sessionId: 'delivered', status: 'dormant', lastMessageAt: now - 3 * HOUR,
        lastTurn: { turnId: 't1', outcome: 'delivered', at: now - 2 * HOUR, summary: '已合入 master' } },
      interrupted,
      { ...base, sessionId: 'stale', status: 'dormant', lastMessageAt: now - 72 * HOUR },
      { ...base, sessionId: 'closed', status: 'closed', closedAt: now - 60_000, lastMessageAt: now - 60_000 },
    ];
    server = createServer((req, res) => {
      const port = (server!.address() as { port: number }).port;
      const pathname = new URL(req.url ?? '/', `http://127.0.0.1:${port}`).pathname;
      const ok = verifyHmac(
        SECRET,
        {
          ts: String(req.headers['x-botmux-cli-ts'] ?? ''),
          nonce: String(req.headers['x-botmux-cli-nonce'] ?? ''),
          sig: String(req.headers['x-botmux-cli-auth'] ?? ''),
        },
        req.socket.remoteAddress ?? '',
        cliAuthBind(req.method ?? 'GET', pathname, port),
      ).ok;
      if (!ok) { res.writeHead(401).end('unauthorized'); return; }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ sessions: rows }));
    });
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject);
      server!.listen(0, '127.0.0.1', resolve);
    });
    const port = (server.address() as { port: number }).port;
    writeFileSync(join(registryDir, 'cli_observe_task.json'), JSON.stringify({
      larkAppId: 'cli_observe_task', ipcPort: port, pid: process.pid, lastHeartbeat: Date.now(),
    }));

    const run = async (args: string[]) => {
      const child = spawnTsEvalWithRepoImports(
        `import { runObserveCommand } from './src/cli/observe-command.js';
         process.exitCode = await runObserveCommand(${JSON.stringify(args)});`,
        { cwd: process.cwd(), env: { ...process.env, HOME: home, SESSION_DATA_DIR: dataDir }, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let stdout = '';
      let stderr = '';
      child.stdout!.setEncoding('utf8');
      child.stderr!.setEncoding('utf8');
      child.stdout!.on('data', chunk => { stdout += chunk; });
      child.stderr!.on('data', chunk => { stderr += chunk; });
      const status = await new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      });
      expect(status, stderr).toBe(0);
      return JSON.parse(stdout).daemons[0].sessions as Array<Record<string, any>>;
    };

    const plain = await run(['--lark-app', 'cli_observe_task']);
    expect(plain.map(s => s.identity.sessionId)).toEqual(['running', 'delivered', 'unstarted', 'stale', 'closed']);
    for (const s of plain) expect(s).not.toHaveProperty('task');

    const active = await run(['--lark-app', 'cli_observe_task', '--active', '--include-task']);
    expect(active.map(s => [s.identity.sessionId, s.task])).toEqual([
      ['running', { kind: 'working', busySinceAt: now - 5 * 60_000 }],
      ['delivered', { kind: 'delivered', at: now - 2 * HOUR, summary: '已合入 master' }],
      ['unstarted', { kind: 'needs_you', reason: 'interrupted', at: now - 60_000, detail: interrupted.lastTurn.detail }],
    ]);

    // Keep the persisted outcome; only advance the input/activity clock.
    interrupted.lastMessageAt = now;
    const narrow = await run(['--lark-app', 'cli_observe_task', '--since', '1h', '--include-task']);
    expect(narrow.map(s => [s.identity.sessionId, s.task])).toEqual([
      ['running', { kind: 'working', busySinceAt: now - 5 * 60_000 }],
      ['unstarted', { kind: 'idle' }],
    ]);
  });
});

describe('botmux observe --tail-lines over a signed mock daemon IPC', () => {
  const APP_ID = 'cli_observe_tail';

  interface MockRequest { method: string; pathname: string; authOk: boolean; }
  interface TailReply { status: number; body?: unknown; prefixChunks?: string[]; }

  let requests: MockRequest[] = [];
  let home = '';
  let dataDir = '';

  // The mock stands in for the owning daemon: every request must carry an HMAC
  // bound to its own method/pathname/port, so a tail path the CLI failed to
  // sign (or signed over a different path) is answered 401 and the test fails.
  async function startTailDaemon(reply: (sessionId: string, lines: number) => TailReply): Promise<void> {
    root = mkdtempSync(join(tmpdir(), 'botmux-observe-tail-'));
    home = join(root, 'home');
    dataDir = join(root, 'data');
    const configDir = join(home, '.botmux');
    const registryDir = join(dataDir, 'dashboard-daemons');
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    mkdirSync(registryDir, { recursive: true });
    const secretPath = join(configDir, '.dashboard-secret');
    writeFileSync(secretPath, SECRET, { mode: 0o600 });
    chmodSync(secretPath, 0o600);

    requests = [];
    const baseRow = {
      sessionId: 'placeholder', larkAppId: APP_ID, chatId: 'oc_observe', rootMessageId: 'om_observe',
      scope: 'thread', botName: 'observe-tail', cliId: 'claude-code', backendType: 'tmux',
      adopt: false, status: 'idle', queued: false, workingDir: '/workspace/demo',
    };
    server = createServer((req, res) => {
      const port = (server!.address() as { port: number }).port;
      const pathname = new URL(req.url ?? '/', `http://127.0.0.1:${port}`).pathname;
      // The host's external health monitor probes newly-bound loopback ports
      // with GET /. Keep that traffic out of the HMAC/business-route recording;
      // every observe API route below still requires its own valid signature.
      if (req.method === 'GET' && pathname === '/' && !req.headers['x-botmux-cli-auth']) {
        res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
        return;
      }
      const authOk = verifyHmac(
        SECRET,
        {
          ts: String(req.headers['x-botmux-cli-ts'] ?? ''),
          nonce: String(req.headers['x-botmux-cli-nonce'] ?? ''),
          sig: String(req.headers['x-botmux-cli-auth'] ?? ''),
        },
        req.socket.remoteAddress ?? '',
        cliAuthBind(req.method ?? 'GET', pathname, port),
      ).ok;
      requests.push({ method: req.method ?? 'GET', pathname, authOk });
      if (!authOk) { res.writeHead(401).end('unauthorized'); return; }

      const sessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
      if (sessionMatch) {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ session: { ...baseRow, sessionId: decodeURIComponent(sessionMatch[1]!) } }));
        return;
      }
      const tailMatch = pathname.match(/^\/api\/local-observe\/([^/]+)\/terminal-tail\/(\d+)$/);
      if (tailMatch) {
        const outcome = reply(decodeURIComponent(tailMatch[1]!), Number(tailMatch[2]!));
        res.writeHead(outcome.status, { 'content-type': 'application/json' });
        for (const chunk of outcome.prefixChunks ?? []) res.write(chunk);
        res.end(outcome.body === undefined ? '' : JSON.stringify(outcome.body));
        return;
      }
      res.writeHead(404).end('not found');
    });
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject);
      server!.listen(0, '127.0.0.1', resolve);
    });
    const port = (server.address() as { port: number }).port;
    writeFileSync(join(registryDir, `${APP_ID}.json`), JSON.stringify({
      larkAppId: APP_ID, ipcPort: port, pid: process.pid, lastHeartbeat: Date.now(),
    }));
  }

  async function runCli(args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
    const child = spawnTsEvalWithRepoImports(
      `import { runObserveCommand } from './src/cli/observe-command.js';
       process.exitCode = await runObserveCommand(${JSON.stringify(args)});`,
      { cwd: process.cwd(), env: { ...process.env, HOME: home, SESSION_DATA_DIR: dataDir }, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    child.stdout!.setEncoding('utf8');
    child.stderr!.setEncoding('utf8');
    child.stdout!.on('data', chunk => { stdout += chunk; });
    child.stderr!.on('data', chunk => { stderr += chunk; });
    const status = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    return { status, stdout, stderr };
  }

  it('sends the tail read as a second HMAC-signed path to the owning daemon and surfaces the lines', async () => {
    await startTailDaemon(() => ({ status: 200, body: { lines: ['build ok', 'tests passed'] } }));

    // A slash and a space in the id prove the signed path carries the encoded id.
    const first = await runCli(['--lark-app', APP_ID, '--session', 'session/tail 1', '--tail-lines', '5']);
    expect(first.status, first.stderr).toBe(0);
    expect(JSON.parse(first.stdout).terminalTail).toEqual({ status: 'ok', lines: ['build ok', 'tests passed'] });
    expect(requests.map(r => [r.method, r.pathname])).toEqual([
      ['GET', '/api/sessions/session%2Ftail%201'],
      ['GET', '/api/local-observe/session%2Ftail%201/terminal-tail/5'],
    ]);
    expect(requests.every(r => r.authOk)).toBe(true);

    // --flag=value form and the inclusive upper bound (1000) take the same signed route.
    const boundary = await runCli(['--lark-app', APP_ID, '--session', 'boundary', '--tail-lines=1000']);
    expect(boundary.status, boundary.stderr).toBe(0);
    expect(JSON.parse(boundary.stdout).terminalTail).toEqual({ status: 'ok', lines: ['build ok', 'tests passed'] });
    expect(requests.map(r => r.pathname)).toContain('/api/local-observe/boundary/terminal-tail/1000');
    expect(requests.every(r => r.authOk)).toBe(true);
  });

  it('never requests a tail, and omits terminalTail, unless --tail-lines is passed', async () => {
    await startTailDaemon(() => ({ status: 200, body: { lines: ['should-never-arrive'] } }));

    const result = await runCli(['--lark-app', APP_ID, '--session', 'plain-session']);
    expect(result.status, result.stderr).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed).not.toHaveProperty('terminalTail');
    expect(requests).toEqual([{ method: 'GET', pathname: '/api/sessions/plain-session', authOk: true }]);
    expect(requests.some(r => r.pathname.includes('terminal-tail'))).toBe(false);
  });

  it('rejects malformed and out-of-range counts with exit 2 before any daemon traffic', async () => {
    await startTailDaemon(() => ({ status: 200, body: { lines: [] } }));
    const bad: string[][] = [
      ['--session', 's', '--tail-lines', '0'],
      ['--session', 's', '--tail-lines', '-3'],
      ['--session', 's', '--tail-lines', '1.5'],
      ['--session', 's', '--tail-lines', 'abc'],
      ['--session', 's', '--tail-lines', '1e3'],
      ['--session', 's', '--tail-lines', '1001'],
      ['--session', 's', '--tail-lines', ''],
    ];
    for (const args of bad) {
      const result = await runCli(args);
      expect(result.status, args.join(' ')).toBe(2);
      expect(result.stderr).toContain('--tail-lines');
      expect(requests, args.join(' ')).toEqual([]);
    }
  });

  it('rejects a missing value and list-context tail requests with exit 2', async () => {
    await startTailDaemon(() => ({ status: 200, body: { lines: [] } }));
    const bad: string[][] = [
      ['--session', 's', '--tail-lines'],
      ['--tail-lines', '5'],
      ['--lark-app', APP_ID, '--tail-lines', '5'],
    ];
    for (const args of bad) {
      const result = await runCli(args);
      expect(result.status, args.join(' ')).toBe(2);
      expect(result.stderr).toContain('--tail-lines');
      expect(requests, args.join(' ')).toEqual([]);
    }
  });

  it('rejects a chunked body over the read budget even when its JSON and tail lines are valid', async () => {
    // Leading JSON whitespace does not change the decoded payload or its own
    // line/byte bounds. Only the streamed response budget can reject it.
    await startTailDaemon(() => ({
      status: 200,
      prefixChunks: Array(32).fill(' '.repeat(64 * 1024)),
      body: { lines: ['valid tail row'] },
    }));
    const result = await runCli(['--lark-app', APP_ID, '--session', 'chunked', '--tail-lines', '5']);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      probe: { status: 'ok' }, terminalTail: { status: 'unavailable' },
    });
    expect(requests.at(-1)).toMatchObject({ pathname: '/api/local-observe/chunked/terminal-tail/5', authOk: true });
  });

  it('downgrades oversized, control-char or failed tail replies to unavailable without failing the session probe', async () => {
    const sixRows = ['row-0', 'row-1', 'row-2', 'row-3', 'row-4', 'EXTRA-RAW-ROW'];
    await startTailDaemon(sessionId => {
      if (sessionId === 'http-503') return { status: 503, body: { error: 'terminal_tail_unavailable' } };
      if (sessionId === 'too-many') return { status: 200, body: { lines: sixRows } };
      if (sessionId === 'control-char') return { status: 200, body: { lines: ['clean-row', 'bad\u0000SECRET-RAW-ROW'] } };
      return { status: 200, body: { lines: ['tail-a', 'tail-b'] } };
    });

    for (const sessionId of ['http-503', 'too-many', 'control-char']) {
      const result = await runCli(['--lark-app', APP_ID, '--session', sessionId, '--tail-lines', '5']);
      expect(result.status, result.stderr).toBe(0);
      const parsed = JSON.parse(result.stdout);
      expect(parsed.probe.status).toBe('ok');
      expect(parsed.terminalTail).toEqual({ status: 'unavailable' });
      // The CLI's bound check must not forward the rejected raw pane text.
      expect(result.stdout).not.toContain('SECRET-RAW-ROW');
      expect(result.stdout).not.toContain('EXTRA-RAW-ROW');
      // The downgrade follows a real, signed attempt against the owning daemon.
      expect(requests.some(r => r.pathname === `/api/local-observe/${sessionId}/terminal-tail/5` && r.authOk)).toBe(true);
    }

    const ok = await runCli(['--lark-app', APP_ID, '--session', 'ok-short', '--tail-lines', '5']);
    expect(ok.status, ok.stderr).toBe(0);
    const parsed = JSON.parse(ok.stdout);
    expect(parsed.probe.status).toBe('ok');
    expect(parsed.terminalTail).toEqual({ status: 'ok', lines: ['tail-a', 'tail-b'] });
  });
});
