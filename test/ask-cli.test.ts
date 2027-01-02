/**
 * CLI boundary regression for `botmux ask` custom replies.
 *
 * Runs the real cmdAsk dispatch in a subprocess against a tiny fake daemon so
 * stdout, stderr, and the process exit code are covered together. Using the
 * source entry through tsx keeps this unit test independent of a prior build.
 */
import { type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { spawnTsScript } from './helpers/ts-runner.js';
import { readRequestBodyJson } from './helpers/read-request-body.js';

const CLI_PATH = join(__dirname, '..', 'src', 'cli.ts');
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function runAsk(
  dataDir: string,
  args = ['ask', 'buttons', '--options', 'yes,no', '请作答'],
  env: NodeJS.ProcessEnv = {},
  onSpawn?: (child: ChildProcessWithoutNullStreams) => void,
  input?: string,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawnTsScript(
      CLI_PATH,
      args,
      {
        env: {
          ...process.env,
          SESSION_DATA_DIR: dataDir,
          BOTMUX_SESSION_ID: 'sess_test',
          BOTMUX_CHAT_ID: 'oc_test',
          BOTMUX_LARK_APP_ID: 'cli_test',
          BOTMUX_ROOT_MESSAGE_ID: 'om_test',
          ...env,
        },
        stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      },
    ) as ChildProcessWithoutNullStreams;

    onSpawn?.(child);
    if (input !== undefined) child.stdin.end(input);
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (status) => resolve({ status, stdout, stderr }));
  });
}

/** Fake servers only handle the ask POST; any other probe gets 404 without its body being parsed. */
function isAskPost(req: IncomingMessage): boolean {
  return req.method === 'POST' && (req.url === '/api/asks' || req.url === '/api/asks/form-v1');
}

/**
 * A stray CLI POST is a POST into the daemon API namespace that the form fake
 * does not serve (e.g. an old client posting /api/asks). Host scanner probes
 * hit arbitrary off-namespace paths such as /probe with non-JSON bodies; those
 * must drain with 404 without failing the contract assertion.
 */
function isStrayFormApiPost(req: IncomingMessage): boolean {
  return req.method === 'POST' && req.url !== '/api/asks/form-v1' && (req.url ?? '').startsWith('/api/');
}

describe('botmux ask — CLI boundary', () => {
  it.each([
    [403, 'origin_unproven', true],
    [409, 'permission_origin_changed', true],
    [422, 'card_delivery_failed', false],
  ] as const)('permission hook keeps the daemon rejection code for HTTP %s / %s', async (status, code, identity) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-hook-error-'));
    tempDirs.push(dataDir);
    const requests: unknown[] = [];
    const server = createServer(async (req, res) => {
      if (!isAskPost(req)) { req.resume(); res.writeHead(404).end(); return; }
      requests.push(await readRequestBodyJson(req, { strict: true }));
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: code, detail: 'private diagnostic '.repeat(50) }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const registryDir = join(dataDir, 'dashboard-daemons');
      mkdirSync(registryDir, { recursive: true });
      writeFileSync(join(registryDir, 'cli_test.json'), JSON.stringify({
        larkAppId: 'cli_test', ipcPort: (server.address() as AddressInfo).port, lastHeartbeat: Date.now(),
      }));
      const result = await runAsk(dataDir, ['hook', 'claude-code'], {
        BOTMUX_WORKFLOW: undefined, BOTMUX_SEND_RELAY: undefined, BOTMUX_ORIGIN_CHANNEL_ID: undefined,
      }, undefined, JSON.stringify({
        hook_event_name: 'PermissionRequest', permission_mode: 'default',
        tool_name: 'Bash', tool_input: { command: 'echo synthetic' },
      }));
      expect(result.status).toBe(0);
      const directive = JSON.parse(result.stdout).hookSpecificOutput;
      expect(directive.hookEventName).toBe('PermissionRequest');
      expect(directive.decision.behavior).toBe('deny');
      expect(requests).toHaveLength(1);
      expect(directive.decision.message).not.toContain('private diagnostic');
      if (identity) {
        expect(directive.decision.message).toContain(`[${code}]`);
        expect(directive.decision.message).not.toMatch(/could not deliver/);
      } else {
        expect(directive.decision.message).not.toMatch(/\[(?:origin_unproven|permission_origin_changed)\]/);
        expect(directive.decision.message).toMatch(/could not deliver/);
      }
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it.each([['ask', '--help'], ['ask', 'buttons', '--help'], ['ask', '-h'], ['interaction-context', '--help']].map(args => ({ args })))(
    'help needs neither a live daemon nor a managed session: $args', async ({ args }) => {
      const dataDir = mkdtempSync(join(tmpdir(), 'botmux-help-'));
      tempDirs.push(dataDir);
      const result = await runAsk(dataDir, args, {
        BOTMUX_SESSION_ID: undefined, BOTMUX_CHAT_ID: undefined, BOTMUX_LARK_APP_ID: undefined,
      });
      expect(result.status).toBe(0);
      expect(result.stdout.length).toBeGreaterThan(0);
      expect(result.stderr).toBe('');
    },
  );

  it('help inside a managed session never posts a card', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-ask-help-session-'));
    tempDirs.push(dataDir);
    const posts: string[] = [];
    const server = createServer((req, res) => {
      if (req.method === 'POST') posts.push(req.url ?? '');
      req.resume();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ kind: 'answered', answers: [['yes']], by: 'ou_test', comment: null }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const registryDir = join(dataDir, 'dashboard-daemons');
      mkdirSync(registryDir, { recursive: true });
      writeFileSync(join(registryDir, 'cli_test.json'), JSON.stringify({
        larkAppId: 'cli_test', ipcPort: (server.address() as AddressInfo).port, lastHeartbeat: Date.now(),
      }));
      const result = await runAsk(dataDir, ['ask', 'buttons', '--options', 'yes,no', '继续吗？', '--help']);
      expect(result.status).toBe(0);
      expect(result.stdout.length).toBeGreaterThan(0);
      expect(posts).toEqual([]);
    } finally {
      await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    }
  });

  it('rejects --diff with an incomplete hunk before contacting a daemon', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-ask-invalid-diff-'));
    tempDirs.push(dir);
    const path = join(dir, 'bad.diff');
    writeFileSync(path, '--- a/demo\n+++ b/demo\n@@ -1 +1 @@\n-old\n');
    const result = await runAsk(dir, ['ask', 'buttons', '--diff=' + path, '--options', 'yes,no', 'Review']);
    expect(result.status).toBe(2);
  });

  it.each([
    [false, false], [false, true], [true, false], [true, true],
  ])('no-deadline CLI uses versioned admission without downgrade (old: %s, diff: %s)', async (oldDaemon, withDiff) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-ask-no-deadline-'));
    tempDirs.push(dataDir);
    const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
    const server = createServer(async (req, res) => {
      if (req.method !== 'POST' || !(req.url ?? '').startsWith('/api/asks')) {
        req.resume(); res.writeHead(404).end(); return;
      }
      const body = await readRequestBodyJson<Record<string, unknown>>(req, { strict: true });
      requests.push({ path: req.url!, body: body! });
      if (oldDaemon) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ kind: 'answered', answers: [['yes']], by: 'ou_test', comment: null, timedOut: false }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const registryDir = join(dataDir, 'dashboard-daemons');
      mkdirSync(registryDir, { recursive: true });
      writeFileSync(join(registryDir, 'cli_test.json'), JSON.stringify({
        larkAppId: 'cli_test', ipcPort: (server.address() as AddressInfo).port, lastHeartbeat: Date.now(),
      }));
      const patch = '--- a/demo\n+++ b/demo\n@@ -1 +1 @@\n-old\n+new\n';
      const path = join(dataDir, 'review.diff');
      if (withDiff) writeFileSync(path, patch);
      const args = withDiff ? ['--diff', path, '--no-text-reply'] : [];
      const result = await runAsk(dataDir, ['ask', 'buttons', ...args, '--timeout', '0', '--options', 'yes,no', '请作答']);
      expect(result.status).toBe(oldDaemon ? 3 : 0);
      expect(requests).toHaveLength(oldDaemon ? 1 : 2);
      const endpoint = withDiff ? '/api/asks/diff-v1' : '/api/asks/no-deadline-v1';
      expect(requests.every(request => request.path === endpoint && request.body.timeoutMs === 0)).toBe(true);
      if (withDiff) for (const { body } of requests) {
        expect(body).toMatchObject({ diff: patch, prompt: '请作答', allowTextReply: false });
        expect(JSON.stringify(body)).not.toContain(path);
      }
      if (!oldDaemon) {
        expect(requests[1]!.body).toMatchObject({ acknowledge: true, requestId: requests[0]!.body.requestId });
        expect(result.stdout).toBe('yes\n');
      }
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });

  it('normalizes literal paragraph separators in a positional prompt', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-ask-newlines-'));
    tempDirs.push(dataDir);
    let requestBody: Record<string, unknown> | undefined;
    const server = createServer(async (req, res) => {
      if (!isAskPost(req)) { req.resume(); res.writeHead(404).end(); return; }
      const body = await readRequestBodyJson<Record<string, unknown>>(req, { strict: true });
      if (body !== undefined) requestBody = body;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ kind: 'answered', answers: [['yes']], by: 'ou_test', comment: null }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const registryDir = join(dataDir, 'dashboard-daemons');
      mkdirSync(registryDir, { recursive: true });
      writeFileSync(join(registryDir, 'cli_test.json'), JSON.stringify({
        larkAppId: 'cli_test', ipcPort: (server.address() as AddressInfo).port, lastHeartbeat: Date.now(),
      }));
      const result = await runAsk(dataDir, [
        'ask', 'buttons', '--options', 'yes,no', '第一段\\n\\n第二段',
      ]);
      expect(result.status).toBe(0);
      expect(requestBody?.prompt).toBe('第一段\n\n第二段');
    } finally {
      await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    }
  });

  it('preserves a bare-alias prompt that starts with the word buttons', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-ask-buttons-prompt-'));
    tempDirs.push(dataDir);
    let requestBody: Record<string, unknown> | undefined;
    const server = createServer(async (req, res) => {
      if (!isAskPost(req)) { req.resume(); res.writeHead(404).end(); return; }
      const body = await readRequestBodyJson<Record<string, unknown>>(req, { strict: true });
      if (body !== undefined) requestBody = body;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ kind: 'answered', answers: [['yes']], by: 'ou_test', comment: null }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const registryDir = join(dataDir, 'dashboard-daemons');
      mkdirSync(registryDir, { recursive: true });
      writeFileSync(join(registryDir, 'cli_test.json'), JSON.stringify({
        larkAppId: 'cli_test', ipcPort: (server.address() as AddressInfo).port, lastHeartbeat: Date.now(),
      }));
      const result = await runAsk(dataDir, [
        'ask', '--options', 'yes,no', 'buttons', '是否继续？',
      ]);
      expect(result.status).toBe(0);
      expect(requestBody?.prompt).toBe('buttons 是否继续？');
    } finally {
      await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    }
  });

  it.each([undefined, 'om_project_card'])('chat scope sends a top-level ask with root=%s', async (root) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-ask-chat-'));
    tempDirs.push(dataDir);
    let requestBody: Record<string, unknown> | undefined;
    const server = createServer(async (req, res) => {
      if (!isAskPost(req)) { req.resume(); res.writeHead(404).end(); return; }
      const body = await readRequestBodyJson<Record<string, unknown>>(req, { strict: true });
      if (body !== undefined) requestBody = body;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ kind: 'answered', answers: [['yes']], by: 'ou_test', comment: null }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const registryDir = join(dataDir, 'dashboard-daemons');
      mkdirSync(registryDir, { recursive: true });
      writeFileSync(join(registryDir, 'cli_test.json'), JSON.stringify({
        larkAppId: 'cli_test', ipcPort: (server.address() as AddressInfo).port, lastHeartbeat: Date.now(),
      }));
      const result = await runAsk(dataDir, undefined, {
        BOTMUX_SESSION_SCOPE: 'chat', BOTMUX_ROOT_MESSAGE_ID: root,
      });
      expect(result).toEqual({ status: 0, stdout: 'yes\n', stderr: '' });
      expect(requestBody).toMatchObject({ chatId: 'oc_test', sessionId: 'sess_test', rootMessageId: null });
    } finally {
      await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    }
  });

  it('thread scope rejects a missing root before contacting the daemon', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-ask-thread-'));
    tempDirs.push(dataDir);
    const result = await runAsk(dataDir, undefined, {
      BOTMUX_SESSION_SCOPE: 'thread', BOTMUX_ROOT_MESSAGE_ID: undefined,
    });
    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('BOTMUX_ROOT_MESSAGE_ID');
  });

  it.each(['answered', 'timedOut'])('SIGINT cannot discard the pending %s result', async kind => {
    const dataDir = mkdtempSync(join(tmpdir(), 'ask-sigint-')); tempDirs.push(dataDir);
    let child: ChildProcessWithoutNullStreams;
    const server = createServer(async (req, res) => {
      if (!isAskPost(req)) { req.resume(); res.writeHead(404).end(); return; }
      const request = await readRequestBodyJson<Record<string, unknown>>(req, { strict: true });
      if (!request) { res.writeHead(400).end(); return; }
      if (!request.acknowledge) child.kill('SIGINT');
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(kind === 'answered'
          ? { kind, answers: [['yes']], by: 'human', comment: null, timedOut: false }
          : { kind, selected: null, by: null, comment: null, timedOut: true }));
      }, 100);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      mkdirSync(join(dataDir, 'dashboard-daemons'));
      writeFileSync(join(dataDir, 'dashboard-daemons/cli_test.json'), JSON.stringify({
        larkAppId: 'cli_test', ipcPort: (server.address() as AddressInfo).port, lastHeartbeat: Date.now(),
      }));
      const result = await runAsk(dataDir, ['ask', 'buttons', '--json', '--options', 'yes,no', '确认？'], {}, c => { child = c; });
      expect(result.status).toBe(kind === 'answered' ? 0 : 124);
      expect(JSON.parse(result.stdout).timedOut).toBe(kind === 'timedOut');
      expect(result.stderr).toContain('Ctrl-C 不取消确认');
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  });

  it('connection loss reconnects with the original invocation and acknowledges the emitted result', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'ask-reconnect-')); tempDirs.push(dataDir);
    const requests: Record<string, unknown>[] = [];
    const server = createServer(async (req, res) => {
      if (!isAskPost(req)) { req.resume(); res.writeHead(404).end(); return; }
      const parsed = await readRequestBodyJson<Record<string, unknown>>(req, { strict: true });
      if (!parsed) { res.writeHead(400).end(); return; }
      requests.push(parsed);
      if (requests.length === 1) { req.socket.destroy(); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ kind: 'answered', answers: [['yes']], by: 'human', comment: null, timedOut: false }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      mkdirSync(join(dataDir, 'dashboard-daemons'));
      writeFileSync(join(dataDir, 'dashboard-daemons/cli_test.json'), JSON.stringify({
        larkAppId: 'cli_test', ipcPort: (server.address() as AddressInfo).port, lastHeartbeat: Date.now(),
      }));
      expect(await runAsk(dataDir)).toEqual({ status: 0, stdout: 'yes\n', stderr: '' });
      expect(requests).toHaveLength(3);
      expect(new Set(requests.map(r => r.requestId)).size).toBe(1);
      expect(requests[2]!.acknowledge).toBe(true);
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  });

  it('emits mixed per-question custom answers through JSON stdout and acknowledges only after delivery', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'ask-custom-cli-')); tempDirs.push(dataDir);
    const requests: Record<string, unknown>[] = [];
    const server = createServer(async (req, res) => {
      if (!isAskPost(req)) { req.resume(); res.writeHead(404).end(); return; }
      const body = await readRequestBodyJson<Record<string, unknown>>(req, { strict: true });
      if (!body) { res.writeHead(400).end(); return; }
      requests.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ kind: 'answered', answers: [[], ['yes']], customAnswers: ['社区 C\n隔离造数', null], by: 'human', comment: null, timedOut: false }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      mkdirSync(join(dataDir, 'dashboard-daemons'));
      writeFileSync(join(dataDir, 'dashboard-daemons/cli_test.json'), JSON.stringify({ larkAppId: 'cli_test', ipcPort: (server.address() as AddressInfo).port, lastHeartbeat: Date.now() }));
      const file = join(dataDir, 'questions.json');
      writeFileSync(file, JSON.stringify(['environment', 'scope'].map(prompt => ({ prompt, multiSelect: false, options: [{ key: 'yes', label: 'Yes' }, { key: 'no', label: 'No' }] }))));
      const out = await runAsk(dataDir, ['ask', 'buttons', '--json', '--questions-file', file]);
      expect(out.status).toBe(0);
      expect(JSON.parse(out.stdout)).toMatchObject({ selected: null, answers: [[], ['yes']], customAnswers: ['社区 C\n隔离造数', null], comment: null });
      expect(requests).toHaveLength(2);
      expect(requests[1].acknowledge).toBe(true);
      expect(requests[1].requestId).toBe(requests[0].requestId);
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  });

  it('non-JSON output cannot carry custom text: only an empty line plus a --json pointer on stderr', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'ask-custom-nonjson-cli-')); tempDirs.push(dataDir);
    const requests: Record<string, unknown>[] = [];
    const server = createServer(async (req, res) => {
      if (!isAskPost(req)) { req.resume(); res.writeHead(404).end(); return; }
      const body = await readRequestBodyJson<Record<string, unknown>>(req, { strict: true });
      requests.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ kind: 'answered', answers: [[]], customAnswers: ['改用隔离环境'], by: 'human', comment: null, timedOut: false }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      mkdirSync(join(dataDir, 'dashboard-daemons'));
      writeFileSync(join(dataDir, 'dashboard-daemons/cli_test.json'), JSON.stringify({ larkAppId: 'cli_test', ipcPort: (server.address() as AddressInfo).port, lastHeartbeat: Date.now() }));
      const out = await runAsk(dataDir, ['ask', 'buttons', '--options', 'yes=Yes,no=No', 'Continue?']);
      expect(out.status).toBe(0);
      expect(out.stdout).toBe('\n');
      expect(out.stdout).not.toContain('改用隔离环境');
      expect(out.stderr).toContain('--json');
      expect(requests.some(r => r.acknowledge === true), 'the answer is still acknowledged after delivery').toBe(true);
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  });

  it('emits a note written next to ticked options as `notes` in JSON stdout, keeping the option keys in `answers`', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'ask-notes-cli-')); tempDirs.push(dataDir);
    const server = createServer(async (req, res) => {
      if (!isAskPost(req)) { req.resume(); res.writeHead(404).end(); return; }
      await readRequestBodyJson<Record<string, unknown>>(req, { strict: true });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ kind: 'answered', answers: [['yes'], ['no']], notes: ['带一只狗', null], by: 'human', comment: null, timedOut: false }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      mkdirSync(join(dataDir, 'dashboard-daemons'));
      writeFileSync(join(dataDir, 'dashboard-daemons/cli_test.json'), JSON.stringify({ larkAppId: 'cli_test', ipcPort: (server.address() as AddressInfo).port, lastHeartbeat: Date.now() }));
      const file = join(dataDir, 'questions.json');
      writeFileSync(file, JSON.stringify(['environment', 'scope'].map(prompt => ({ prompt, multiSelect: false, options: [{ key: 'yes', label: 'Yes' }, { key: 'no', label: 'No' }] }))));
      const out = await runAsk(dataDir, ['ask', 'buttons', '--json', '--questions-file', file]);
      expect(out.status).toBe(0);
      const json = JSON.parse(out.stdout);
      expect(json).toMatchObject({ answers: [['yes'], ['no']], notes: ['带一只狗', null], comment: null });
      expect(json).not.toHaveProperty('customAnswers');
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  });

  it('--multi 发送多选问题并输出逗号分隔的 keys', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-ask-cli-'));
    tempDirs.push(dataDir);
    let requestBody: Record<string, unknown> | undefined;

    const server = createServer(async (req, res) => {
      if (!isAskPost(req)) { req.resume(); res.writeHead(404).end(); return; }
      const parsed = await readRequestBodyJson<Record<string, unknown>>(req, { strict: true });
      if (!parsed) { res.writeHead(400).end(); return; }
      requestBody = parsed;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        kind: 'answered',
        answers: [['a', 'c']],
        by: 'ou_test',
        comment: null,
        timedOut: false,
      }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    try {
      const port = (server.address() as AddressInfo).port;
      const registryDir = join(dataDir, 'dashboard-daemons');
      mkdirSync(registryDir, { recursive: true });
      writeFileSync(
        join(registryDir, 'cli_test.json'),
        JSON.stringify({ larkAppId: 'cli_test', ipcPort: port, lastHeartbeat: Date.now() }),
      );

      const result = await runAsk(dataDir, [
        'ask', 'buttons', '--multi', '--options', 'a=A,b=B,c=C', '请选择',
      ]);
      expect(result).toMatchObject({ status: 0, stdout: 'a,c\n', stderr: '' });
      expect(requestBody?.questions).toEqual([{
        prompt: '请选择',
        multiSelect: true,
        options: [
          { key: 'a', label: 'A' },
          { key: 'b', label: 'B' },
          { key: 'c', label: 'C' },
        ],
      }]);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => err ? reject(err) : resolve());
      });
    }
  });

  it('--multi --json 恰好选 1 项时 selected 恒为 null（不因形状退化成 key）', async () => {
    // 回归护栏：`selected` 是「单问单选」的向后兼容值（toLegacySelected 的形状判据
    // 恰好 1 问 × 1 key）。多选恰好选 1 项时形状同样是 1×1，若不显式清零，`selected`
    // 会退化出一个 key，令其含义随选中数量漂移。--multi 下必须恒 null，调用方读
    // `answers[0]`。
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-ask-cli-'));
    tempDirs.push(dataDir);

    const server = createServer(async (req, res) => {
      if (!isAskPost(req)) { req.resume(); res.writeHead(404).end(); return; }
      if (await readRequestBodyJson(req, { strict: true }) === undefined) { res.writeHead(400).end(); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        kind: 'answered',
        answers: [['b']],
        by: 'ou_test',
        comment: null,
        timedOut: false,
      }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    try {
      const port = (server.address() as AddressInfo).port;
      const registryDir = join(dataDir, 'dashboard-daemons');
      mkdirSync(registryDir, { recursive: true });
      writeFileSync(
        join(registryDir, 'cli_test.json'),
        JSON.stringify({ larkAppId: 'cli_test', ipcPort: port, lastHeartbeat: Date.now() }),
      );

      const result = await runAsk(dataDir, [
        'ask', 'buttons', '--multi', '--json', '--options', 'a=A,b=B,c=C', '请选择',
      ]);
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        selected: null,
        answers: [['b']],
        by: 'ou_test',
        comment: null,
        timedOut: false,
      });
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => err ? reject(err) : resolve());
      });
    }
  });

  it('文字作答保持空 stdout / exit 0，并在 stderr 指明用 --json 读取 comment', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-ask-cli-'));
    tempDirs.push(dataDir);

    const server = createServer((req, res) => {
      req.resume();
      if (!isAskPost(req)) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        kind: 'answered',
        answers: [[]],
        by: 'ou_test',
        comment: '我想先灰度 10% 再全量',
        timedOut: false,
      }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    try {
      const port = (server.address() as AddressInfo).port;
      const registryDir = join(dataDir, 'dashboard-daemons');
      mkdirSync(registryDir, { recursive: true });
      writeFileSync(
        join(registryDir, 'cli_test.json'),
        JSON.stringify({ larkAppId: 'cli_test', ipcPort: port, lastHeartbeat: Date.now() }),
      );

      const result = await runAsk(dataDir);
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('\n');
      expect(result.stderr).toContain('用户以文字作答');
      expect(result.stderr).toContain('--json');
      expect(result.stderr).toContain('comment');
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => err ? reject(err) : resolve());
      });
    }
  });

  it('--mention <ou_id> 透传 mentionedOpenId 到 daemon', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-ask-cli-'));
    tempDirs.push(dataDir);
    let requestBody: Record<string, unknown> | undefined;

    const server = createServer(async (req, res) => {
      if (!isAskPost(req)) { req.resume(); res.writeHead(404).end(); return; }
      const body = await readRequestBodyJson<Record<string, unknown>>(req, { strict: true });
      if (body !== undefined) requestBody = body;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        kind: 'answered',
        answers: [['yes']],
        by: 'ou_test',
        comment: null,
        timedOut: false,
      }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    try {
      const port = (server.address() as AddressInfo).port;
      const registryDir = join(dataDir, 'dashboard-daemons');
      mkdirSync(registryDir, { recursive: true });
      writeFileSync(
        join(registryDir, 'cli_test.json'),
        JSON.stringify({ larkAppId: 'cli_test', ipcPort: port, lastHeartbeat: Date.now() }),
      );

      const result = await runAsk(dataDir, [
        'ask', 'buttons',
        '--mention', 'ou_humanTarget0001',
        '--options', 'yes,no', '继续吗？',
      ]);
      expect(result.status).toBe(0);
      expect(requestBody?.mentionedOpenId).toBe('ou_humanTarget0001');
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => err ? reject(err) : resolve());
      });
    }
  });

  it('--json 完整输出超出 pipe 容量的文字作答', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-ask-cli-'));
    tempDirs.push(dataDir);
    const comment = 'x'.repeat(500_000);

    const server = createServer((req, res) => {
      req.resume();
      if (!isAskPost(req)) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        kind: 'answered',
        answers: [[]],
        by: 'ou_test',
        comment,
        timedOut: false,
      }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    try {
      const port = (server.address() as AddressInfo).port;
      const registryDir = join(dataDir, 'dashboard-daemons');
      mkdirSync(registryDir, { recursive: true });
      writeFileSync(
        join(registryDir, 'cli_test.json'),
        JSON.stringify({ larkAppId: 'cli_test', ipcPort: port, lastHeartbeat: Date.now() }),
      );

      const result = await runAsk(dataDir, [
        'ask', 'buttons', '--json', '--options', 'yes,no', '请作答',
      ]);
      expect(result.status).toBe(0);
      expect(Buffer.byteLength(result.stdout)).toBeGreaterThan(400_000);
      expect(JSON.parse(result.stdout)).toMatchObject({
        selected: null,
        answers: [[]],
        by: 'ou_test',
        comment,
        timedOut: false,
      });

    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => err ? reject(err) : resolve());
      });
    }
  }, 30_000);

  it('--mention ou_id:显示名 形态只取冒号前 open_id', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-ask-cli-'));
    tempDirs.push(dataDir);
    let requestBody: Record<string, unknown> | undefined;

    const server = createServer(async (req, res) => {
      if (!isAskPost(req)) { req.resume(); res.writeHead(404).end(); return; }
      const body = await readRequestBodyJson<Record<string, unknown>>(req, { strict: true });
      if (body !== undefined) requestBody = body;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        kind: 'answered', answers: [['yes']], by: 'ou_test', comment: null, timedOut: false,
      }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    try {
      const port = (server.address() as AddressInfo).port;
      const registryDir = join(dataDir, 'dashboard-daemons');
      mkdirSync(registryDir, { recursive: true });
      writeFileSync(
        join(registryDir, 'cli_test.json'),
        JSON.stringify({ larkAppId: 'cli_test', ipcPort: port, lastHeartbeat: Date.now() }),
      );

      const result = await runAsk(dataDir, [
        'ask', 'buttons',
        '--mention', 'ou_abcdef123456:张伟',
        '--options', 'yes,no', '继续吗？',
      ]);
      expect(result.status).toBe(0);
      expect(requestBody?.mentionedOpenId).toBe('ou_abcdef123456');
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => err ? reject(err) : resolve());
      });
    }
  });

  it('--mention 非 ou_ 形态（union_id/乱填）直接 exit 2，不请求 daemon', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-ask-cli-'));
    tempDirs.push(dataDir);

    const result = await runAsk(dataDir, [
      'ask', 'buttons',
      '--mention', 'on_6741d98b6423c1b46e1ef7a5e6dd',
      '--options', 'yes,no', '继续吗？',
    ]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('open_id');
  });
});

describe('question file CLI', () => {
  it('sends a whole round with defaults and returns all answers as JSON without requiring --json', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-ask-round-')); tempDirs.push(dataDir);
    const questions = [
      { prompt: 'scope', multiSelect: false, options: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }], defaultSelectedKeys: ['a'] },
      { prompt: 'states', multiSelect: true, options: [{ key: 'x', label: 'X' }, { key: 'y', label: 'Y' }], defaultSelectedKeys: ['x', 'y'] },
    ];
    const file = join(dataDir, 'round.json'); writeFileSync(file, JSON.stringify(questions));
    let body: any;
    const server = createServer(async (req, res) => {
      if (!isAskPost(req)) { req.resume(); res.writeHead(404).end(); return; }
      const parsed = await readRequestBodyJson<Record<string, unknown>>(req, { strict: true });
      if (!parsed) { res.writeHead(400).end(); return; }
      body = parsed;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ kind: 'answered', answers: [['b'], ['x']], by: 'ou_test', comment: null, timedOut: false }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const registry = join(dataDir, 'dashboard-daemons'); mkdirSync(registry);
      writeFileSync(join(registry, 'cli_test.json'), JSON.stringify({ larkAppId: 'cli_test', ipcPort: (server.address() as AddressInfo).port, lastHeartbeat: Date.now() }));
      const result = await runAsk(dataDir, ['ask', 'buttons', `--questions-file=${file}`]);
      expect(result.status).toBe(0); expect(result.stderr).toBe('');
      expect(body.questions).toEqual(questions);
      expect(JSON.parse(result.stdout)).toMatchObject({ answers: [['b'], ['x']], selected: null, by: 'ou_test' });
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  });

  it.each([
    ['--questions-file', '/unused.json', '--options', 'yes,no'],
    ['--questions-file=/unused.json', '--options=yes,no'],
    ['--questions-file=/unused.json', '--multi'],
    ['--questions-file', '/unused.json', 'ignored prompt'],
    ['--questions-file=', '--json'],
    ['--questions-file'],
  ])('rejects ambiguous or missing file parameters: %j', async (...args) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-ask-round-invalid-')); tempDirs.push(dataDir);
    const result = await runAsk(dataDir, ['ask', 'buttons', ...args]);
    expect(result.status).toBe(2); expect(result.stderr).toContain('--questions-file');
    expect(result.stdout).toBe('');
  });
});

describe('botmux ask — atomic input form CLI', () => {
  const questions = [
    { prompt: 'Next action', multiSelect: false, options: [{ key: 'go', label: 'Continue' }, { key: 'stop', label: 'Stop' }] },
    { prompt: 'Hours', multiSelect: false, options: [], input: { type: 'number', min: 0 } },
    { prompt: 'Note', multiSelect: false, options: [], input: { type: 'text', required: false } },
  ];
  it.each([
    { response: { kind: 'answered', answers: [['go'], [], []], inputs: [null, '2.50', null], by: 'ou_actual', comment: null, timedOut: false }, status: 0, inputs: [null, '2.50', null] },
    { response: { kind: 'answered', answers: [[], [], []], by: 'ou_actual', comment: 'Stop; need more evidence', timedOut: false }, status: 0, inputs: [null, null, null] },
    { response: { kind: 'timedOut', selected: null, by: null, comment: null, timedOut: true }, status: 124, inputs: null },
    { response: { kind: 'invalidated', reason: 'cancelled', selected: null, by: null, comment: null, timedOut: false }, status: 3, inputs: null },
    { response: { kind: 'invalidated', reason: 'user_cancelled', failureCode: 'user_cancelled', selected: null, by: null, comment: null, timedOut: false }, status: 3, inputs: null, cancelled: true },
  ])('preserves form result and acknowledges the original request: $response.kind', async ({ response, status, inputs, cancelled }) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-ask-form-cli-')); tempDirs.push(dataDir);
    const file = join(dataDir, 'form.json'); writeFileSync(file, JSON.stringify(questions));
    const requests: any[] = [];
    const strayPosts: string[] = [];
    const server = createServer(async (req, res) => {
      if (!(req.method === 'POST' && req.url === '/api/asks/form-v1')) { if (isStrayFormApiPost(req)) strayPosts.push(req.url ?? ''); req.resume(); res.writeHead(404).end(); return; }
      requests.push(await readRequestBodyJson(req, { strict: true }));
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(response));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const registry = join(dataDir, 'dashboard-daemons'); mkdirSync(registry);
      writeFileSync(join(registry, 'cli_test.json'), JSON.stringify({ larkAppId: 'cli_test', ipcPort: (server.address() as AddressInfo).port, lastHeartbeat: Date.now() }));
      const result = await runAsk(dataDir, ['ask', 'buttons', '--questions-file', file, '--answerer=ou_actual', '--json']);
      expect(result.status).toBe(status);
      const stdoutJson = JSON.parse(result.stdout);
      expect(stdoutJson).toMatchObject({ inputs, answers: response.kind === 'answered' ? response.answers : null, selected: null, comment: response.comment });
      expect(stdoutJson.cancelled).toBe(cancelled === true ? true : undefined);
      expect(strayPosts).toEqual([]);
      expect(requests).toHaveLength(2);
      expect(requests[0]).toMatchObject({ originKind: 'explicit', answererOpenId: 'ou_actual', questions: [questions[0], { ...questions[1], input: { ...questions[1].input, required: true, maxLength: 1000 } }, { ...questions[2], input: { ...questions[2].input, maxLength: 1000 } }] });
      expect(requests[1]).toEqual({ ...requests[0], acknowledge: true });
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  });

  it.each([true, false])('fails once on an old receiver without dropping form/answerer restrictions (form=%s)', async form => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-ask-old-cli-')); tempDirs.push(dataDir);
    const file = join(dataDir, 'form.json'); writeFileSync(file, JSON.stringify(questions));
    let calls = 0;
    const strayPosts: string[] = [];
    const server = createServer(async (req, res) => {
      if (!(req.method === 'POST' && req.url === '/api/asks/form-v1')) { if (isStrayFormApiPost(req)) strayPosts.push(req.url ?? ''); req.resume(); res.writeHead(404).end(); return; }
      await readRequestBodyJson(req, { strict: true }); calls++;
      res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'not_found' }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const registry = join(dataDir, 'dashboard-daemons'); mkdirSync(registry);
      writeFileSync(join(registry, 'cli_test.json'), JSON.stringify({ larkAppId: 'cli_test', ipcPort: (server.address() as AddressInfo).port, lastHeartbeat: Date.now() }));
      const result = await runAsk(dataDir, ['ask', 'buttons', ...(form ? ['--questions-file', file] : ['--options', 'yes,no', 'Decide']), '--answerer', 'ou_actual']);
      expect(result.status).not.toBe(0); expect(result.stdout).toBe(''); expect(calls).toBe(1); expect(strayPosts).toEqual([]);
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  });

  it.each(['bad-user', '', 'on_other_app'])('rejects malformed respondent before transport: %s', async answerer => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-ask-answerer-')); tempDirs.push(dataDir);
    const result = await runAsk(dataDir, ['ask', 'buttons', '--options', 'yes,no', `--answerer=${answerer}`, 'Decide']);
    expect(result.status).toBe(2); expect(result.stdout).toBe(''); expect(result.stderr).toContain('--answerer');
  });
});

describe('botmux ask buttons --no-wait', () => {
  async function withFakeDaemon(
    handle: (body: Record<string, unknown>) => { status: number; payload: unknown },
  ): Promise<{ result: { status: number | null; stdout: string; stderr: string }; requests: Array<Record<string, unknown>> }> {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-ask-no-wait-'));
    tempDirs.push(dataDir);
    const requests: Array<Record<string, unknown>> = [];
    const server = createServer(async (req, res) => {
      if (req.method !== 'POST' || !(req.url ?? '').startsWith('/api/asks')) {
        req.resume(); res.writeHead(404).end(); return;
      }
      const body = await readRequestBodyJson<Record<string, unknown>>(req, { strict: true });
      requests.push(body ?? {});
      const { status, payload } = handle(body ?? {});
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const registryDir = join(dataDir, 'dashboard-daemons');
      mkdirSync(registryDir, { recursive: true });
      writeFileSync(join(registryDir, 'cli_test.json'), JSON.stringify({
        larkAppId: 'cli_test', ipcPort: (server.address() as AddressInfo).port, lastHeartbeat: Date.now(),
      }));
      const result = await runAsk(dataDir, ['ask', 'buttons', '--options', 'yes,no', '--no-wait', '请作答']);
      return { result, requests };
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }

  it('exits 0 at once with pending card metadata and no acknowledgement post', async () => {
    const { result, requests } = await withFakeDaemon(body => body.noWait === true
      ? { status: 200, payload: { requestId: body.requestId, status: 'pending', askId: 'ask-1', cardMessageId: 'om_card' } }
      : { status: 200, payload: { kind: 'answered', answers: [['yes']], by: 'ou_test', comment: null, timedOut: false } });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      requestId: requests[0]!.requestId, status: 'pending', askId: 'ask-1', cardMessageId: 'om_card',
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ noWait: true, timeoutMs: 300_000 });
  });

  it('exits non-zero with JSON stdout and a stderr diagnostic when registration fails', async () => {
    const { result, requests } = await withFakeDaemon(() => ({
      status: 400, payload: { ok: false, error: 'unsupported_fields' },
    }));
    expect(result.status).toBe(3);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: 'error' });
    expect(result.stderr.length).toBeGreaterThan(0);
    expect(requests).toHaveLength(1);
  });

  it('exits non-zero when the ask settles invalidated before the card ack', async () => {
    const { result } = await withFakeDaemon(body => ({
      status: 200,
      payload: { requestId: body.requestId, status: 'settled', askId: 'ask-1',
        result: { kind: 'invalidated', reason: 'card dispatch failed', selected: null, by: null, comment: null, timedOut: false } },
    }));
    expect(result.status).toBe(3);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: 'settled' });
    expect(result.stderr.length).toBeGreaterThan(0);
  });

  it('exits 0 when the ask is already answered by the time the card ack lands', async () => {
    const { result } = await withFakeDaemon(body => ({
      status: 200,
      payload: { requestId: body.requestId, status: 'settled', askId: 'ask-1',
        result: { kind: 'answered', answers: [['yes']], by: 'ou_test', comment: null, timedOut: false } },
    }));
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: 'settled' });
  });

  it('accepts a raw terminal AskResult from an older daemon or ended gateway route', async () => {
    const { result } = await withFakeDaemon(() => ({
      status: 200,
      payload: { kind: 'answered', answers: [['yes']], by: 'ou_test', comment: null, timedOut: false },
    }));
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: 'settled', result: { kind: 'answered' } });
  });

  it('exits non-zero for a raw invalidated AskResult', async () => {
    const { result } = await withFakeDaemon(() => ({
      status: 200,
      payload: { kind: 'invalidated', reason: 'session closed', selected: null, by: null, comment: null, timedOut: false },
    }));
    expect(result.status).toBe(3);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: 'settled', result: { kind: 'invalidated' } });
  });

  it('acknowledges a settled no-wait result after flush so the sweep does not re-dispatch', async () => {
    const { result, requests } = await withFakeDaemon(() => ({
      status: 200,
      payload: { requestId: 'rid', status: 'settled', askId: 'ask-1',
        result: { kind: 'answered', answers: [['yes']], by: 'ou_test', comment: null, timedOut: false } },
    }));
    expect(result.status).toBe(0);
    expect(requests).toHaveLength(2);
    expect(requests[1]).toMatchObject({ acknowledge: true, requestId: requests[0]!.requestId });
    expect(requests[1]!.noWait).toBeUndefined();
  });

  it('retries a retryable transport failure with the same requestId and confirms pending', async () => {
    let calls = 0;
    const { result, requests } = await withFakeDaemon(body => {
      calls += 1;
      if (calls === 1) return { status: 503, payload: { ok: false, error: 'startup_not_ready' } };
      return { status: 200, payload: { requestId: body.requestId, status: 'pending', askId: 'ask-1', cardMessageId: 'om_card' } };
    });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: 'pending', cardMessageId: 'om_card' });
    expect(requests).toHaveLength(2);
    expect(requests[1]!.requestId).toBe(requests[0]!.requestId);
    expect(requests[1]!.noWait).toBe(true);
  });

  it('does not retry a deterministic 4xx registration failure', async () => {
    let calls = 0;
    const { result, requests } = await withFakeDaemon(() => {
      calls += 1;
      return { status: 400, payload: { ok: false, error: 'bad_noWait' } };
    });
    expect(result.status).toBe(3);
    expect(requests).toHaveLength(1);
  });

  it('without --no-wait the same daemon answer still blocks, prints the key and acknowledges', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-ask-sync-'));
    tempDirs.push(dataDir);
    const requests: Array<Record<string, unknown>> = [];
    const server = createServer(async (req, res) => {
      if (req.method !== 'POST' || !(req.url ?? '').startsWith('/api/asks')) {
        req.resume(); res.writeHead(404).end(); return;
      }
      const body = await readRequestBodyJson<Record<string, unknown>>(req, { strict: true });
      requests.push(body ?? {});
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ kind: 'answered', answers: [['yes']], by: 'ou_test', comment: null, timedOut: false }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const registryDir = join(dataDir, 'dashboard-daemons');
      mkdirSync(registryDir, { recursive: true });
      writeFileSync(join(registryDir, 'cli_test.json'), JSON.stringify({
        larkAppId: 'cli_test', ipcPort: (server.address() as AddressInfo).port, lastHeartbeat: Date.now(),
      }));
      const result = await runAsk(dataDir, ['ask', 'buttons', '--options', 'yes,no', '请作答']);
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('yes\n');
      expect(requests).toHaveLength(2);
      expect(requests[1]).toMatchObject({ acknowledge: true, requestId: requests[0]!.requestId });
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});

describe('botmux ask buttons — card shell and --timeout-default', () => {
  /** Fake daemon answering every ask POST through `handle`; returns the CLI outcome and bodies. */
  async function withDaemon(
    args: string[],
    handle: (body: Record<string, unknown>) => unknown,
  ): Promise<{ result: { status: number | null; stdout: string; stderr: string }; requests: Array<Record<string, unknown>> }> {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-ask-shell-'));
    tempDirs.push(dataDir);
    const requests: Array<Record<string, unknown>> = [];
    const server = createServer(async (req, res) => {
      if (!isAskPost(req)) { req.resume(); res.writeHead(404).end(); return; }
      const body = await readRequestBodyJson<Record<string, unknown>>(req, { strict: true }) ?? {};
      requests.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(handle(body)));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const registryDir = join(dataDir, 'dashboard-daemons');
      mkdirSync(registryDir, { recursive: true });
      writeFileSync(join(registryDir, 'cli_test.json'), JSON.stringify({
        larkAppId: 'cli_test', ipcPort: (server.address() as AddressInfo).port, lastHeartbeat: Date.now(),
      }));
      return { result: await runAsk(dataDir, args), requests };
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }
  const defaulted = { kind: 'timedOut', selected: null, by: null, comment: null, timedOut: true, defaultApplied: true, answers: [['a']] };
  const plainTimeout = { kind: 'timedOut', selected: null, by: null, comment: null, timedOut: true };
  const shellArgs = (dir: string) => {
    const body = join(dir, 'plan.md');
    writeFileSync(body, '**方案**\n<at id=all></at>请看');
    return ['ask', 'buttons', '--title', '[待确认] 范围', '--template', 'orange', '--body-file', body, '--layout', 'row',
      '--options', 'a=最近7天（推荐）,b=平销7天', '--timeout', '30', '--timeout-default', 'a', '--request-id', 'ih-6043288', '按哪个范围跑？'];
  };

  it.each([
    [['--template', 'pink'], '--template'],
    [['--title', '题'.repeat(61)], '--title'],
    [['--title', '--quick'], '--title'],
    [['--body-file', '/nonexistent/plan.md'], '--body-file'],
    [['--body-file', '@big'], '--body-file'],
    [['--body-file', '@small', '--diff', '@diff'], '--diff'],
    [['--layout', 'row', '--multi'], '--layout'],
    [['--layout', 'column'], '--layout'],
    [['--timeout-default', 'z'], '--timeout-default'],
    [['--timeout-default', 'yes', '--timeout', '0'], '--timeout-default'],
    [['--timeout-default', 'yes', '--multi'], '--timeout-default'],
  ])('rejects %j with exit 2 before contacting a daemon', async (flags, mention) => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-ask-shell-args-'));
    tempDirs.push(dir);
    writeFileSync(join(dir, 'big.md'), 'a'.repeat(8 * 1024 + 1));
    writeFileSync(join(dir, 'small.md'), 'ok');
    writeFileSync(join(dir, 'x.diff'), '--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n');
    const resolved = flags.map(flag => flag === '@big' ? join(dir, 'big.md') : flag === '@small' ? join(dir, 'small.md')
      : flag === '@diff' ? join(dir, 'x.diff') : flag);
    const result = await runAsk(dir, ['ask', 'buttons', ...resolved, '--options', 'yes,no', 'Decide']);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain(mention);
  });

  it('rejects --layout row with --questions-file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-ask-shell-qf-'));
    tempDirs.push(dir);
    const file = join(dir, 'q.json');
    writeFileSync(file, JSON.stringify([{ prompt: 'p', multiSelect: false, options: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }] }]));
    const result = await runAsk(dir, ['ask', 'buttons', '--layout', 'row', '--questions-file', file]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('--layout');
  });

  it('sends the shell (mentions stripped, --layout row turns on --quick) and a default applied on timeout exits 125 with the key', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-ask-shell-body-'));
    tempDirs.push(dir);
    const { result, requests } = await withDaemon(shellArgs(dir), () => defaulted);
    expect(requests[0]).toMatchObject({
      title: '[待确认] 范围', template: 'orange', bodyMarkdown: '**方案**\n请看', layout: 'row', timeoutDefaultKey: 'a',
      requestId: 'ih-6043288', timeoutMs: 30_000,
      questions: [{ prompt: '按哪个范围跑？', multiSelect: false, allowCustom: false,
        options: [{ key: 'a', label: '最近7天（推荐）' }, { key: 'b', label: '平销7天' }] }],
    });
    expect(result.status).toBe(125);
    expect(result.stdout).toBe('a\n');
    expect(result.stderr).toContain('--timeout-default');
    expect(result.stderr).toContain('不是本人选择');
    expect(requests.at(-1)).toMatchObject({ acknowledge: true, requestId: 'ih-6043288' });
  });

  it('--json reports defaultApplied, selected and answers for the default; a click reports defaultApplied=false', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-ask-shell-json-'));
    tempDirs.push(dir);
    const timedOut = await withDaemon([...shellArgs(dir), '--json'], () => defaulted);
    expect(timedOut.result.status).toBe(125);
    expect(JSON.parse(timedOut.result.stdout)).toEqual({ selected: 'a', answers: [['a']], by: null, comment: null, timedOut: true, defaultApplied: true });
    const clicked = await withDaemon([...shellArgs(dir), '--json'], () => ({ kind: 'answered', answers: [['b']], by: 'ou_x', comment: null, timedOut: false }));
    expect(clicked.result.status).toBe(0);
    expect(JSON.parse(clicked.result.stdout)).toEqual({ selected: 'b', answers: [['b']], by: 'ou_x', comment: null, timedOut: false, defaultApplied: false });
  });

  it('without --timeout-default a timeout prints the same bytes and exit code as before', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-ask-shell-compat-'));
    tempDirs.push(dir);
    const json = await withDaemon(['ask', 'buttons', '--options', 'yes,no', '--json', '请作答'], () => plainTimeout);
    expect(json.result.status).toBe(124);
    expect(json.result.stdout).toBe('{"selected":null,"answers":null,"by":null,"comment":null,"timedOut":true}\n');
    expect(json.requests[0]).not.toHaveProperty('timeoutDefaultKey');
    expect(json.requests[0]).not.toHaveProperty('title');
    const plain = await withDaemon(['ask', 'buttons', '--options', 'yes,no', '请作答'], () => plainTimeout);
    expect(plain.result.status).toBe(124);
    expect(plain.result.stdout).toBe('');
  });

  it('--no-wait then a reconnect with the same arguments and --request-id gets the recorded default and acknowledges it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-ask-shell-reconnect-'));
    tempDirs.push(dir);
    const first = await withDaemon([...shellArgs(dir), '--no-wait'], body => ({
      requestId: body.requestId, status: 'pending', askId: 'ask-1', cardMessageId: 'om_card' }));
    expect(first.result.status).toBe(0);
    expect(JSON.parse(first.result.stdout)).toMatchObject({ requestId: 'ih-6043288', status: 'pending' });
    // Same arguments again, with --no-wait: the daemon replays the recorded terminal result.
    const again = await withDaemon([...shellArgs(dir), '--no-wait'], body => ({
      requestId: body.requestId, status: 'settled', askId: 'ask-1', result: defaulted }));
    expect(again.result.status).toBe(125);
    expect(JSON.parse(again.result.stdout)).toMatchObject({ status: 'settled', result: { defaultApplied: true, answers: [['a']] } });
    expect(again.requests[1]).toMatchObject({ acknowledge: true, requestId: 'ih-6043288' });
    // And without --no-wait: the blocking path prints the key.
    const blocking = await withDaemon(shellArgs(dir), () => defaulted);
    expect(blocking.result.status).toBe(125);
    expect(blocking.result.stdout).toBe('a\n');
    // Every run sent the identical invocation, so the daemon can match it to the first receipt.
    const strip = ({ noWait: _n, acknowledge: _a, ...rest }: Record<string, unknown>) => rest;
    expect(strip(again.requests[0]!)).toEqual(strip(first.requests[0]!));
    expect(strip(blocking.requests[0]!)).toEqual(strip(first.requests[0]!));
  });

  it('a multi-line text reply is returned verbatim in --json comment', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-ask-shell-text-'));
    tempDirs.push(dir);
    const comment = '先不跑\n换成平销 14 天\n  保留缩进';
    const { result } = await withDaemon(['ask', 'buttons', '--options', 'yes,no', '--json', '请作答'],
      () => ({ kind: 'answered', answers: [[]], by: 'ou_x', comment, timedOut: false }));
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ selected: null, comment });
  });

  it('help lists the --json fields and the shell flags', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-ask-shell-help-'));
    tempDirs.push(dir);
    const result = await runAsk(dir, ['ask', '--help']);
    for (const text of ['--json', 'comment', 'defaultApplied', '--title', '--template', '--body-file', '--layout row', '--timeout-default', '--into']) {
      expect(result.stdout).toContain(text);
    }
  });
});

describe('botmux ask --into — CLI boundary', () => {
  async function withIntoDaemon(
    args: string[],
    respond: (body: Record<string, unknown>, reqIndex: number) => { status: number; payload: unknown },
    env: NodeJS.ProcessEnv = {},
  ) {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-ask-into-cli-'));
    tempDirs.push(dataDir);
    const requests: Record<string, unknown>[] = [];
    const server = createServer(async (req, res) => {
      if (!isAskPost(req)) { req.resume(); res.writeHead(404).end(); return; }
      const body = await readRequestBodyJson(req, { strict: true }) as Record<string, unknown>;
      requests.push(body);
      const { status, payload } = respond(body, requests.length - 1);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const registryDir = join(dataDir, 'dashboard-daemons');
      mkdirSync(registryDir, { recursive: true });
      writeFileSync(join(registryDir, 'cli_test.json'), JSON.stringify({
        larkAppId: 'cli_test', ipcPort: (server.address() as AddressInfo).port, lastHeartbeat: Date.now(),
      }));
      const result = await runAsk(dataDir, args, {
        BOTMUX_WORKFLOW: undefined, BOTMUX_SEND_RELAY: undefined, BOTMUX_ORIGIN_CHANNEL_ID: undefined,
        ...env,
      });
      return { result, requests };
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }

  it.each([
    ['space form', ['ask', 'buttons', '--into', 'om_topic_a', '--options', 'yes,no', '确认发版？']],
    ['equals form', ['ask', 'buttons', '--into=om_topic_a', '--options', 'yes,no', '确认发版？']],
    ['bare alias', ['ask', '--into', 'om_topic_a', '--options', 'yes,no', '确认发版？']],
  ])('forwards intoRootMessageId without leaking it into prompt (%s) in chat-scope sessions', async (_label, args) => {
    const { result, requests } = await withIntoDaemon(
      args,
      () => ({ status: 200, payload: { kind: 'answered', answers: [['yes']], by: 'ou_user', comment: null, timedOut: false } }),
      { BOTMUX_SESSION_SCOPE: 'chat', BOTMUX_ROOT_MESSAGE_ID: '' },
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('yes\n');
    expect(requests[0]).toMatchObject({
      rootMessageId: null,
      intoRootMessageId: 'om_topic_a',
      prompt: '确认发版？',
    });
    expect(requests.at(-1)).toMatchObject({
      acknowledge: true,
      intoRootMessageId: 'om_topic_a',
    });
  });

  it.each([
    ['missing value before flag', ['ask', 'buttons', '--into', '--quick', '--options', 'yes,no', '确认？']],
    ['empty equals', ['ask', 'buttons', '--into=', '--options', 'yes,no', '确认？']],
    ['non-om id', ['ask', 'buttons', '--into', 'oc_chat123', '--options', 'yes,no', '确认？']],
    ['duplicate --into', ['ask', 'buttons', '--into', 'om_topic_a', '--into', 'om_topic_b', '--options', 'yes,no', '确认？']],
  ])('rejects invalid --into (%s) with exit code 2 without contacting daemon', async (_label, args) => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-ask-into-bad-'));
    tempDirs.push(dir);
    const result = await runAsk(dir, args);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('--into');
  });

  it.each([
    [403, 'into_chat_mismatch'],
    [409, 'identity_conflict'],
  ] as const)('fails fast without retrying on deterministic daemon HTTP %s (%s)', async (status, code) => {
    const { result, requests } = await withIntoDaemon(
      ['ask', 'buttons', '--into', 'om_other_chat', '--request-id', 'req-fixed', '--options', 'yes,no', '确认？'],
      () => ({ status, payload: { ok: false, error: code } }),
    );
    expect(result.status).toBe(3);
    expect(requests).toHaveLength(1);
    expect(result.stderr).toContain(code);
  });
});
