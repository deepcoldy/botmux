import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  formatGuestVerdict, GUEST_GUARD_ENV, judgeGuestCall, parseGuestGuardLaunch, parseGuestHookPayload, type AskOwner, type GuestGuardLaunch,
} from '../src/core/guest-guard/hook.js';
import { guestGuardHookCommand } from '../src/adapters/hook-command.js';
import { spawnTsScript } from './helpers/ts-runner.js';

let root: string;
let workspace: string;
let home: string;
let launch: GuestGuardLaunch;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'guest-hook-')));
  workspace = join(root, 'project');
  home = join(root, 'home');
  mkdirSync(join(home, '.ssh'), { recursive: true });
  mkdirSync(join(home, '.botmux', 'data'), { recursive: true });
  mkdirSync(workspace);
  writeFileSync(join(workspace, 'README.md'), 'hello\n');
  launch = { v: 1, workspace, dataDir: join(home, '.botmux', 'data'), external: false, delegation: true, approvals: true, readable: [], hook: { cmd: 'botmux', args: [] } };
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe('guest hook payloads', () => {
  it('reads the tool call of every supported contract', () => {
    const input = { command: 'ls' };
    expect(parseGuestHookPayload({ tool_name: 'Bash', tool_input: input, cwd: '/w' })).toEqual({ name: 'Bash', input, cwd: '/w' });
    expect(parseGuestHookPayload({ toolName: 'bash', input })).toEqual({ name: 'bash', input });
    expect(parseGuestHookPayload({ toolName: 'bash', toolInput: input })).toEqual({ name: 'bash', input });
    expect(parseGuestHookPayload({ toolCall: { name: 'run_command', args: input } })).toEqual({ name: 'run_command', input });
    for (const other of [null, 'x', {}, { tool_name: '' }, { tool_name: 7 }]) expect(parseGuestHookPayload(other)).toBeUndefined();
  });

  it('does not judge a call by a truncated or unstructured input', async () => {
    const asked = vi.fn<AskOwner>(async () => 'denied');
    for (const payload of [
      { toolName: 'bash', toolInput: { command: 'ls' }, toolInputTruncated: true },
      { tool_name: 'Read', tool_input: 'README.md' },
      { tool_name: 'Read', tool_input: ['README.md'] },
    ]) await expect(judgeGuestCall(parseGuestHookPayload(payload)!, launch, { home }, asked)).resolves.toMatchObject({ allow: false });
    expect(asked).toHaveBeenCalledTimes(3);
  });

  it('lets a CLI read the overflow it parked itself, and nothing next to it', async () => {
    const projects = join(home, '.claude', 'projects', 'p');
    const asked = vi.fn<AskOwner>(async () => 'denied');
    const read = (path: string) => judgeGuestCall(parseGuestHookPayload({
      tool_name: 'Read', tool_input: { file_path: path }, transcript_path: join(projects, 'sess.jsonl'), session_id: 'sess',
    })!, launch, { home }, asked);
    await expect(read(join(projects, 'sess', 'tool-results', '1.txt'))).resolves.toEqual({ allow: true });
    await expect(read(join(projects, 'other', 'tool-results', '1.txt'))).resolves.toMatchObject({ allow: false });

    const brain = join(home, '.gemini', 'antigravity-cli', 'brain');
    const agyRead = (path: string) => judgeGuestCall(parseGuestHookPayload({
      toolCall: { name: 'read_file', args: { Path: path } }, artifactDirectoryPath: join(brain, 'mine'),
    })!, launch, { home }, asked);
    await expect(agyRead(join(brain, 'mine', 'plan.md'))).resolves.toEqual({ allow: true });
    await expect(agyRead(join(brain, 'other', 'plan.md'))).resolves.toMatchObject({ allow: false });
  });
});

describe('web addresses', () => {
  it('asks when a public name leads to a private machine', async () => {
    const asked = vi.fn<AskOwner>(async () => 'denied');
    const fetch = (url: string, addresses: string[] | Error) => judgeGuestCall({ name: 'WebFetch', input: { url } }, launch, { home }, asked, async () => {
      if (addresses instanceof Error) throw addresses;
      return addresses.map(address => ({ address, family: address.includes(':') ? 6 : 4 }));
    });
    for (const inside of [['127.0.0.1'], ['93.184.215.14', '10.0.0.7'], ['169.254.169.254'], ['::1'], ['fd00::1'], ['::ffff:192.168.1.1']]) {
      await expect(fetch('https://intranet.example.com/', inside), inside.join()).resolves.toMatchObject({ allow: false });
    }
    expect(asked).toHaveBeenCalledTimes(6);
    for (const outside of [['93.184.215.14'], ['2606:2800:21f:cb07:6820:80da:af6b:8b2c'], new Error('ENOTFOUND')]) {
      await expect(fetch('https://example.com/', outside)).resolves.toEqual({ allow: true });
    }
  });

  it('covers read tools that also open addresses', async () => {
    const asked = vi.fn<AskOwner>(async () => 'denied');
    const call = { name: 'read', input: { path: 'https://intranet.example.com/' } };
    await expect(judgeGuestCall(call, launch, { home }, asked, async () => [{ address: '10.0.0.1', family: 4 }])).resolves.toMatchObject({ allow: false });
  });
});

describe('what the owner is shown', () => {
  it('names the directory the call runs in and the agent that asks', async () => {
    const asked = vi.fn<AskOwner>(async () => 'denied');
    const judge = (payload: unknown) => judgeGuestCall(parseGuestHookPayload(payload)!, launch, { home }, asked);
    await judge({ tool_name: 'Bash', tool_input: { command: 'npm test' }, cwd: join(workspace, 'a'), session_id: 's' });
    await judge({ tool_name: 'bash', tool_input: { command: 'npm test', workdir: 'b' }, session_id: 's', agent_id: 'helper' });
    expect(asked.mock.calls.map(([request]) => [request.view.cwd, request.agent])).toEqual([[join(workspace, 'a'), 's'], [join(workspace, 'b'), 's/helper']]);
  });

  it('shows the whole input of a shell call that is not understood', async () => {
    const asked = vi.fn<AskOwner>(async () => 'denied');
    await judgeGuestCall({ name: 'Bash', input: { command: 'ls', env: { BASH_ENV: './x' } } }, launch, { home }, asked);
    expect(asked.mock.calls[0]![0].view.text).toContain('BASH_ENV');
  });
});

describe('launch policy', () => {
  it('treats anything unreadable as absent, and unclear flags as the strict value', () => {
    for (const raw of [undefined, '', '{', 'null', '{"v":2}', JSON.stringify({ ...launch, workspace: '' }), JSON.stringify({ ...launch, dataDir: 1 })]) {
      expect(parseGuestGuardLaunch(raw)).toBeUndefined();
    }
    expect(parseGuestGuardLaunch(JSON.stringify({ v: 1, workspace, dataDir: '/d', readable: ['/a', 'rel', 3] })))
      .toEqual({ v: 1, workspace, dataDir: '/d', external: true, delegation: false, approvals: true, readable: ['/a'] });
  });
});

describe('verdicts', () => {
  it('runs a call only when it is safe or approved', async () => {
    const answers = ['approved', 'denied', 'timed_out', 'no_owner', 'undeliverable', 'too_long', 'too_many', 'stale', 'unreachable'] as const;
    for (const answer of answers) {
      const verdict = await judgeGuestCall({ name: 'Write', input: { file_path: join(workspace, 'a.txt'), content: 'x' } }, launch, { home }, async () => answer);
      expect(verdict.allow, answer).toBe(answer === 'approved');
      if (answer !== 'approved') expect(verdict.message).toBeTruthy();
    }
    const never = vi.fn<AskOwner>();
    await expect(judgeGuestCall({ name: 'Read', input: { file_path: 'README.md' } }, launch, { home }, never)).resolves.toEqual({ allow: true });
    // Botmux' own credentials are not up for approval.
    await expect(judgeGuestCall({ name: 'Read', input: { file_path: join(home, '.botmux', 'bots.json') } }, launch, { home }, never)).resolves.toMatchObject({ allow: false });
    // Where the hook cannot reach the daemon it says so instead of waiting for an answer.
    const offline = await judgeGuestCall({ name: 'Write', input: { file_path: 'a.txt', content: 'x' } }, { ...launch, approvals: false }, { home }, never);
    expect(offline).toMatchObject({ allow: false, message: expect.any(String) });
    expect(never).not.toHaveBeenCalled();
  });

  it('spells a refusal the way each hook contract expects, and says nothing when allowed', () => {
    const refusal = { allow: false, message: 'no "quotes"\nplease' };
    expect(JSON.parse(formatGuestVerdict(refusal, 'pre-tool-use'))).toEqual({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: refusal.message },
    });
    expect(JSON.parse(formatGuestVerdict(refusal, 'antigravity'))).toEqual({ decision: 'deny', reason: refusal.message });
    expect(JSON.parse(formatGuestVerdict(refusal, 'plain'))).toEqual({ block: true, reason: refusal.message });
    expect((['pre-tool-use', 'antigravity', 'plain'] as const).map(format => formatGuestVerdict({ allow: true }, format))).toEqual(['', '', '']);
  });
});

/** The real command in its own process, as a CLI runs it. */
describe('guest-guard command', () => {
  let server: Server | undefined;
  let requests: Array<{ url: string; body: any }>;
  let connectionClosed: Promise<unknown> | undefined;
  beforeEach(() => { requests = []; });
  afterEach(async () => { if (server) { server.closeAllConnections(); server.close(); server = undefined; } });

  async function daemon(answer: (count: number) => { status: number; body?: unknown } | undefined): Promise<number> {
    server = createServer(async (req, res) => {
      // Port scanners on a shared machine reach this server too.
      if (req.method !== 'POST') { res.writeHead(404).end(); return; }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      requests.push({ url: req.url!, body: JSON.parse(Buffer.concat(chunks).toString()) });
      connectionClosed = once(res, 'close');
      const reply = answer(requests.length);
      if (reply) res.writeHead(reply.status, { 'content-type': 'application/json' }).end(JSON.stringify(reply.body ?? {}));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return (server.address() as AddressInfo).port;
  }

  function start(payload: unknown, env: Record<string, string | undefined> = {}, args = ['pre-tool-use']) {
    const child = spawnTsScript(resolve('src/standalone-entry.ts'), ['guest-guard', ...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        PATH: process.env.PATH, HOME: home, SESSION_DATA_DIR: launch.dataDir, BOTMUX_SESSION_ID: 's-1', BOTMUX_LARK_APP_ID: 'cli_bot',
        [GUEST_GUARD_ENV]: JSON.stringify(launch), ...env,
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout!.on('data', chunk => { stdout += chunk; });
    child.stderr!.on('data', chunk => { stderr += chunk; });
    child.stdin!.on('error', () => {});
    child.stdin!.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
    const done = once(child, 'close').then(([code]) => ({ code, stdout, stderr }));
    return { child, done };
  }
  const bash = (command: string) => ({ tool_name: 'Bash', tool_input: { command }, cwd: workspace });

  it('answers safe calls on its own and refuses whatever it cannot judge', async () => {
    const [safe, broken, unguarded, foreign, unreachable] = await Promise.all([
      start(bash('cat README.md | head -3')).done,
      start('{not json').done,
      start(bash('ls'), { [GUEST_GUARD_ENV]: undefined }).done,
      start(bash('rm -rf /'), { [GUEST_GUARD_ENV]: undefined }, ['pre-tool-use', 'if-guarded']).done,
      start(bash('npm test'), { BOTMUX_SESSION_ID: undefined }).done,
    ]);
    expect(safe).toMatchObject({ code: 0, stdout: '' });
    expect(broken).toMatchObject({ code: 2, stdout: '' });
    expect(unguarded).toMatchObject({ code: 2, stdout: '' });
    // A user-wide hook file also fires in the owner's own sessions.
    expect(foreign).toMatchObject({ code: 0, stdout: '', stderr: '' });
    expect(unreachable.code).toBe(0);
    expect(JSON.parse(unreachable.stdout).hookSpecificOutput.permissionDecision).toBe('deny');
  }, 60_000);

  it('waits for the owner and passes on the answer', async () => {
    const port = await daemon(count => ({ status: 200, body: { ok: true, outcome: count === 1 ? 'approved' : 'denied' } }));
    const env = { BOTMUX_DAEMON_IPC_PORT: String(port) };
    const approved = await start(bash('npm test'), env).done;
    expect(approved).toMatchObject({ code: 0, stdout: '' });
    expect(requests[0]).toMatchObject({
      url: '/api/sessions/s-1/guest-approval',
      body: { reason: 'command', risk: 'normal', view: { kind: 'command', tool: 'Bash', text: 'npm test', omitted: 0 } },
    });
    const denied = await start(bash('npm test'), env, ['plain']).done;
    expect(JSON.parse(denied.stdout)).toMatchObject({ block: true });
  }, 60_000);

  it('asks again after losing the daemon, and does not after a definite refusal', async () => {
    const port = await daemon(count => count === 1 ? { status: 503 } : count === 2 ? { status: 403 } : { status: 200, body: { outcome: 'approved' } });
    const env = { BOTMUX_DAEMON_IPC_PORT: String(port) };
    await expect(start(bash('npm test'), env).done).resolves.toMatchObject({ code: 0, stdout: '' });
    expect(requests).toHaveLength(3);
    server!.closeAllConnections();
    server!.close();
    requests = [];
    const refusing = await daemon(() => ({ status: 403 }));
    const refused = await start(bash('npm test'), { BOTMUX_DAEMON_IPC_PORT: String(refusing) }).done;
    expect(JSON.parse(refused.stdout).hookSpecificOutput.permissionDecision).toBe('deny');
    expect(requests).toHaveLength(1);
  }, 60_000);

  it('gives up at once when the turn is over, but not while the daemon is coming back', async () => {
    const port = await daemon(count => count === 2 ? { status: 503 } : { status: 409 });
    const started = Date.now();
    const over = await start(bash('npm test'), { BOTMUX_DAEMON_IPC_PORT: String(port) }).done;
    expect(JSON.parse(over.stdout).hookSpecificOutput.permissionDecision).toBe('deny');
    expect(requests).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(45_000);
    const { child, done } = start(bash('npm test'), { BOTMUX_DAEMON_IPC_PORT: String(port) });
    await vi.waitFor(() => expect(requests.length).toBeGreaterThanOrEqual(3), { timeout: 30_000, interval: 50 });
    child.kill('SIGTERM');
    await done;
  }, 60_000);

  it('hangs up when the CLI ends it, so that the request can be withdrawn', async () => {
    const port = await daemon(() => undefined);
    const { child, done } = start(bash('npm test'), { BOTMUX_DAEMON_IPC_PORT: String(port) });
    await vi.waitFor(() => expect(requests).toHaveLength(1), { timeout: 30_000, interval: 50 });
    child.kill('SIGTERM');
    await connectionClosed;
    expect((await done).stdout).toBe('');
  }, 60_000);

  it('refuses through the shell line even when the command itself is gone', async () => {
    const { spawnSync } = await import('node:child_process');
    const run = (command: string, env: Record<string, string>) => spawnSync('/bin/sh', ['-c', command], { env: { PATH: '/nonexistent', HOME: home, ...env }, input: '{}', encoding: 'utf8' });
    const broken = (...args: Parameters<typeof guestGuardHookCommand>) => guestGuardHookCommand(...args).replaceAll(process.execPath, '/nonexistent/botmux');
    expect(run(broken('pre-tool-use', 'session'), {}).status).toBe(2);
    expect(run(broken('pre-tool-use', 'user-file'), { [GUEST_GUARD_ENV]: '{}' }).status).toBe(2);
    expect(run(broken('pre-tool-use', 'user-file'), {}).status).toBe(0);
    // Antigravity runs the tool unless a hook that exits normally prints the refusal.
    const agy = run(broken('antigravity', 'user-file'), { [GUEST_GUARD_ENV]: '{}' });
    expect(agy.status).toBe(0);
    expect(JSON.parse(agy.stdout)).toMatchObject({ decision: 'deny' });
    expect(run(broken('antigravity', 'user-file'), {})).toMatchObject({ status: 0, stdout: '' });
  });
});
