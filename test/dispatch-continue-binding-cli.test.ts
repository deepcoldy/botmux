/**
 * `botmux dispatch --continue-binding <root> [--apply]`: the CLI entry for
 * moving a thread-scoped dispatch report binding to the live session that
 * continues the source thread. Real CLI process against an isolated data dir;
 * the daemon IPC is a local stand-in that records the route and body it was
 * asked for and (for --apply) performs the transfer the way the daemon route
 * does. What is pinned here is the command's own behaviour: which route it
 * calls with what, what it refuses, and that a transferred binding lets the
 * ordinary `--into --result-delivery publish-and-relay` through.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';
import {
  createDispatchReportBinding, dispatchReportBindingSecretPath, verifyDispatchReportBinding,
} from '../src/core/dispatch-report-binding.js';
import { loadOrCreateDashboardSecret } from '../src/dashboard/auth.js';

const APP = 'cli_continue_source';
const CHAT = 'oc_source';
const THREAD = 'om_source_thread';
const ROOT = 'om_business_root';
const ORIGINAL = 'session-original';
const CURRENT = 'current';

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
  json: any;
  /** Route bodies the CLI posted, in order. */
  posts: Array<{ url: string; body: any }>;
}

async function run(args: string[], data: string, home: string, bots: string): Promise<Run> {
  const posts: Run['posts'] = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    // The stand-in emulates the daemon IPC API. On a shared host an external
    // loopback prober (observed Go-http-client GET / scans) can reach the
    // listening port during the short run; such non-API noise is not the CLI
    // behaviour under test and must not pollute the recorded route calls.
    if (req.url?.startsWith('/api/')) posts.push({ url: req.url, body });
    if (req.url === '/api/report-relay/continue') {
      // Stand-in for the daemon route (covered by dispatch-report-continuation-route.test.ts).
      const registryPath = join(data, 'orchestrate-dispatch.json');
      const registry = JSON.parse(readFileSync(registryPath, 'utf8'));
      const entry = registry[ROOT];
      const secret = loadOrCreateDashboardSecret(dispatchReportBindingSecretPath(data));
      const current = verifyDispatchReportBinding(secret, ROOT, entry.reportBinding);
      if (!current) { res.writeHead(409, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: 'dispatch_binding_unproven' })); return; }
      const already = current.targetSessionId === CURRENT;
      if (body.apply === true && !already) {
        const { domain: _domain, ...payload } = current;
        entry.reportBinding = createDispatchReportBinding(secret, { ...payload, targetSessionId: CURRENT });
        writeFileSync(registryPath, JSON.stringify(registry));
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, applied: body.apply === true && !already, dispatchRoot: ROOT,
        previousTargetSessionId: already ? CURRENT : ORIGINAL, targetSessionId: CURRENT }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, messageId: 'om_kickoff' }));
  });
  // Ephemeral port: hardcoded ports can be crossed by unrelated processes on a
  // shared host (observed phantom root-path requests in batch runs); the child
  // learns the assigned port through BOTMUX_DAEMON_IPC_PORT below.
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const port = (server.address() as AddressInfo).port;
  const code = `
    import { registerBot } from ${JSON.stringify(pathToFileURL(resolve('src/bot-registry.ts')).href)};
    const state = registerBot({ larkAppId: ${JSON.stringify(APP)}, larkAppSecret: 'fake', cliId: 'claude-code', allowedUsers: [], topicUnavailablePolicy: 'stop' });
    state.client.request = async ({ method, url }) => {
      if (method !== 'GET' || !url.includes('/im/v1/messages/')) throw new Error('Unexpected request');
      const id = url.split('/').at(-1);
      return { code: 0, data: { items: [{ message_id: id, chat_id: ${JSON.stringify(CHAT)}, deleted: false, thread_id: 'omt_thread' }] } };
    };
    state.client.im.v1.message.reply = async () => ({ code: 0, data: { message_id: 'om_kickoff' } });
    process.argv = ['node', 'botmux', 'dispatch', ...${JSON.stringify(args)}];
    await import(${JSON.stringify(pathToFileURL(resolve('src/cli.ts')).href)});
  `;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !key.startsWith('BOTMUX_') && !['BOTS_CONFIG', 'SESSION_DATA_DIR'].includes(key)));
  try {
    const result = await new Promise<{ status: number | null; stdout: string; stderr: string }>((done, reject) => {
      const child = spawnTsEvalWithRepoImports(code, { env: { ...env, HOME: home, USERPROFILE: home, SESSION_DATA_DIR: data,
        BOTS_CONFIG: bots, BOTMUX_DAEMON_IPC_PORT: String(port), BOTMUX_MULTI_TOPIC_ENABLED: 'true' },
        stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000 });
      let stdout = ''; let stderr = '';
      child.stdout!.on('data', chunk => { stdout += chunk; }); child.stderr!.on('data', chunk => { stderr += chunk; });
      child.once('error', reject); child.once('close', status => done({ status, stdout, stderr }));
    });
    let json: any;
    try { json = JSON.parse(result.stdout.trim().split('\n').at(-1) ?? ''); } catch { json = undefined; }
    return { ...result, json, posts };
  } finally {
    server.closeAllConnections(); await new Promise<void>(done => server.close(() => done()));
  }
}

/** One isolated data dir whose binding still names the closed original session. */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'dispatch-continue-binding-'));
  const data = join(root, 'data'); const home = join(root, 'home');
  for (const p of [data, home, join(data, '.botmux-cli-pids')]) mkdirSync(p, { recursive: true });
  seedPersistedSessionRows(data, APP, {
    [ORIGINAL]: { sessionId: ORIGINAL, larkAppId: APP, chatId: CHAT, scope: 'thread', status: 'closed', rootMessageId: THREAD },
    [CURRENT]: { sessionId: CURRENT, larkAppId: APP, chatId: CHAT, rootMessageId: THREAD, scope: 'thread', status: 'active',
      createdAt: '2026-12-04T03:00:00.000Z', workingDir: root },
  });
  writeFileSync(join(data, '.botmux-cli-pids', String(process.pid)), JSON.stringify({ sessionId: CURRENT, turnId: 'turn-1' }));
  const secret = loadOrCreateDashboardSecret(dispatchReportBindingSecretPath(data));
  writeFileSync(join(data, 'orchestrate-dispatch.json'), JSON.stringify({ [ROOT]: {
    orchRoot: THREAD, orchSessionId: ORIGINAL, status: 'accepted', transportState: 'dispatched', acceptanceState: 'accepted',
    reportBinding: createDispatchReportBinding(secret, { dispatchRoot: ROOT, targetLarkAppId: APP, targetSessionId: ORIGINAL,
      targetChatId: CHAT, targetScope: 'thread', sourceName: '候选只读验收', issuedAt: '2026-11-29T07:37:59.852Z' }),
  } }));
  const bots = join(root, 'bots.json');
  writeFileSync(bots, JSON.stringify([
    { larkAppId: APP, larkAppSecret: 'test', cliId: 'claude-code', allowedUsers: [] },
    { larkAppId: 'cli_worker', larkAppSecret: 'test', cliId: 'codex', allowedUsers: [] },
  ]));
  return { root, data, home, bots, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const bindingTarget = (data: string) => {
  const entry = JSON.parse(readFileSync(join(data, 'orchestrate-dispatch.json'), 'utf8'))[ROOT];
  return verifyDispatchReportBinding(loadOrCreateDashboardSecret(dispatchReportBindingSecretPath(data)), ROOT, entry.reportBinding)?.targetSessionId;
};

describe('dispatch --continue-binding', () => {
  it('prechecks by default: asks the host and leaves the binding alone', async () => {
    const f = fixture();
    try {
      const result = await run(['--continue-binding', ROOT], f.data, f.home, f.bots);
      expect(result.status, result.stderr).toBe(0);
      expect(result.posts).toEqual([{ url: '/api/report-relay/continue', body: { dispatchRoot: ROOT, sessionId: CURRENT } }]);
      expect(result.json).toMatchObject({ ok: true, applied: false, previousTargetSessionId: ORIGINAL, targetSessionId: CURRENT });
      expect(bindingTarget(f.data)).toBe(ORIGINAL);
    } finally { f.cleanup(); }
  });

  it('--apply transfers the binding, after which the ordinary --into publication dispatch is accepted', async () => {
    const f = fixture();
    try {
      const into = ['--into', ROOT, '--bot-app', 'cli_worker', '--brief', 'do task', '--result-delivery', 'publish-and-relay'];
      const before = await run(into, f.data, f.home, f.bots);
      expect(before.status).toBe(1);
      expect(before.stderr).toContain('没有指向本会话的有效派单绑定');
      expect(before.posts).toEqual([]);

      const applied = await run(['--continue-binding', ROOT, '--apply'], f.data, f.home, f.bots);
      expect(applied.status, applied.stderr).toBe(0);
      expect(applied.posts).toEqual([{ url: '/api/report-relay/continue', body: { dispatchRoot: ROOT, apply: true, sessionId: CURRENT } }]);
      expect(applied.json).toMatchObject({ ok: true, applied: true });
      expect(bindingTarget(f.data)).toBe(CURRENT);

      // The binding gate now lets the same dispatch through to daemon admission.
      // Later --bot-app steps need live Lark membership, which this fixture does
      // not serve, so the run is pinned to how far it gets, not its exit status.
      const after = await run(into, f.data, f.home, f.bots);
      expect(after.stderr).not.toContain('没有指向本会话的有效派单绑定');
      expect(after.posts.some(post => post.url.endsWith('/project-dispatch-policy'))).toBe(true);
    } finally { f.cleanup(); }
  });

  it('reports a host refusal and exits non-zero without touching the binding', async () => {
    const f = fixture();
    try {
      const registryPath = join(f.data, 'orchestrate-dispatch.json');
      const registry = JSON.parse(readFileSync(registryPath, 'utf8'));
      registry[ROOT].reportBinding.payload.targetSessionId = 'session_forged';
      writeFileSync(registryPath, JSON.stringify(registry));
      const before = readFileSync(registryPath, 'utf8');
      const result = await run(['--continue-binding', ROOT, '--apply'], f.data, f.home, f.bots);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('dispatch_binding_unproven');
      expect(readFileSync(registryPath, 'utf8')).toBe(before);
    } finally { f.cleanup(); }
  });

  it.each([
    ['--apply without --continue-binding', ['--apply', '--into', ROOT, '--bot-app', 'cli_worker', '--brief', 'x']],
    ['--continue-binding with dispatch options', ['--continue-binding', ROOT, '--into', ROOT, '--bot-app', 'cli_worker', '--brief', 'x']],
    // Any other dispatch option counts too, including ones the standalone rule
    // does not name one by one: nothing may be silently dropped beside it.
    ['--continue-binding with a single optional dispatch option', ['--continue-binding', ROOT, '--kind', 'review']],
    ['--continue-binding with a launch option', ['--continue-binding', ROOT, '--model', 'gpt-6-astra']],
    ['--continue-binding with a delegation option', ['--continue-binding', ROOT, '--delegate', 'schedule:create']],
  ])('refuses %s', async (_name, args) => {
    const f = fixture();
    try {
      const result = await run(args, f.data, f.home, f.bots);
      expect(result.status).toBe(1);
      expect(result.posts).toEqual([]);
    } finally { f.cleanup(); }
  });
});
