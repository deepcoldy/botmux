/**
 * P2 (second channel) regression: resolveSessionAppId() bulk-registers every
 * live config AFTER the gate's validated hosted snapshot. With two rows for the
 * same app id (hosted first, direct second) — or a concurrent hosted→direct
 * rewrite — the last registerBot() wins and reconstructs a direct AppSecret
 * client. This runs the real CLI against a loopback hosted edge AND a separate
 * recording "direct OpenAPI" endpoint, asserting the read goes through the
 * hosted proxy and the direct endpoint (token exchange + message read) is never
 * contacted.
 */
import http from 'node:http';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  HOSTED_APP_ID,
  HOSTED_BOT_ID,
  HOSTED_GENERATION,
  HOSTED_HBT,
  HOSTED_INCARNATION,
  MACHINE_SECRET_CANARY,
  startMockStack,
  type MockStack,
} from './helpers/hosted-edge-mock.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';
import { spawnTsScript } from './helpers/ts-runner.js';

const CLI_PATH = join(__dirname, '..', 'src', 'cli.ts');
const SID = 'sess_dup_app';
const CHAT_ID = 'oc_dup_app';
const ROOT_MESSAGE_ID = 'om_dup_root';
const MESSAGE_ID = 'om_dup_message';
const TEXT = 'DUP_APP_HOSTED_READ_OK';
const DIRECT_SECRET_CANARY = 'DIRECT_ROW_APP_SECRET_' + MACHINE_SECRET_CANARY.slice(-12);

let root: string;
let stack: MockStack;
let directServer: http.Server;
let directBase: string;
const directHits: string[] = [];

function startDirectRecorder(): Promise<string> {
  directHits.length = 0;
  directServer = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    // The host's external health monitor probes newly-bound loopback ports
    // with GET /. It is not a direct OpenAPI request; authenticated/business
    // traffic continues through the recorder and token handling below.
    if (req.method === 'GET' && url.pathname === '/' && !req.headers.authorization) {
      res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
      return;
    }
    directHits.push(`${req.method} ${url.pathname}`);
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      if (url.pathname.includes('tenant_access_token')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 0, tenant_access_token: 'direct-token-should-not-be-used', expire: 7200 }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 0, msg: 'success', data: { items: [{ message_id: MESSAGE_ID, body: { content: JSON.stringify({ text: TEXT }) } }], has_more: false } }));
    });
  });
  return new Promise(resolve => {
    directServer.listen(0, '127.0.0.1', () => {
      const port = (directServer.address() as { port: number }).port;
      directBase = `http://127.0.0.1:${port}`;
      resolve(directBase);
    });
  });
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'hosted-dup-app-'));
  stack = await startMockStack();
  await startDirectRecorder();
});

afterEach(async () => {
  await stack.stop();
  await new Promise<void>(resolve => directServer.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
});

function seed(): string {
  const dataDir = join(root, 'data');
  const credentialRef = join(root, 'hosted-credential.json');
  writeFileSync(credentialRef, JSON.stringify({
    hbt: HOSTED_HBT, hostedBotId: HOSTED_BOT_ID, generation: HOSTED_GENERATION, incarnation: HOSTED_INCARNATION,
  }), { mode: 0o600 });
  chmodSync(credentialRef, 0o600);
  const botsConfig = join(root, 'bots.json');
  writeFileSync(botsConfig, JSON.stringify([
    {
      larkAppId: HOSTED_APP_ID,
      larkAppSecret: MACHINE_SECRET_CANARY,
      cliId: 'claude-code',
      larkTransport: { mode: 'hosted', platformUrl: stack.edgeBase, credentialRef, hostedBotId: HOSTED_BOT_ID },
    },
    {
      // Duplicate app row: a stale/direct form that must never win.
      larkAppId: HOSTED_APP_ID,
      larkAppSecret: DIRECT_SECRET_CANARY,
      cliId: 'claude-code',
      openApiBaseUrl: directBase,
    },
  ]));
  seedPersistedSessionRows(dataDir, HOSTED_APP_ID, {
    [SID]: {
      sessionId: SID, larkAppId: HOSTED_APP_ID, chatId: CHAT_ID, rootMessageId: ROOT_MESSAGE_ID,
      title: 'dup app', chatType: 'group', scope: 'chat', status: 'active', createdAt: '2026-12-14T00:00:00.000Z',
    },
  });
  stack.controls.messageItems = [{
    message_id: MESSAGE_ID, root_id: ROOT_MESSAGE_ID, parent_id: ROOT_MESSAGE_ID, chat_id: CHAT_ID,
    msg_type: 'text', create_time: '1767225600000',
    sender: { id: 'ou_sender', id_type: 'open_id', sender_type: 'user' },
    body: { content: JSON.stringify({ text: TEXT }) },
  }];
  return dataDir;
}

function runCli(dataDir: string, args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: root,
      SESSION_DATA_DIR: dataDir,
      BOTS_CONFIG: join(root, 'bots.json'),
      BOTMUX_LARK_APP_ID: HOSTED_APP_ID,
      BOTMUX_LARK_HOSTED: '1',
      BOTMUX_SESSION_ID: SID,
      BOTMUX_CHAT_ID: CHAT_ID,
      BOTMUX_SESSION_SCOPE: 'chat',
      BOTMUX_ROOT_MESSAGE_ID: ROOT_MESSAGE_ID,
      NODE_ENV: 'test',
      BOTMUX_HOSTED_ALLOW_LOOPBACK_HTTP: '1',
    };
    for (const key of ['BOTMUX_SEND_RELAY', 'BOTMUX_HOST_RELAY_AUTHORIZED', 'BOTMUX_READ_ISOLATION', 'BOTMUX_READ_ISOLATED']) {
      delete env[key];
    }
    const child = spawnTsScript(CLI_PATH, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => child.kill(), 30_000);
    let stdout = '';
    let stderr = '';
    child.stdout!.on('data', c => { stdout += c; });
    child.stderr!.on('data', c => { stderr += c; });
    child.once('error', reject);
    child.once('close', status => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
}

describe('duplicate live app rows cannot downgrade the validated hosted snapshot', () => {
  it.each([
    ['history', ['history', '--limit', '1']],
    ['quoted', ['quoted', MESSAGE_ID, '--no-download']],
  ])('%s reads via hosted proxy and never exchanges a direct token', async (_tool, args) => {
    const dataDir = seed();
    const result = await runCli(dataDir, args);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(TEXT);

    const hostedReads = stack.requests.filter(r => r.role === 'machine->edge'
      && r.path.includes('/lark-proxy/open-apis/im/v1/messages'));
    expect(hostedReads).toHaveLength(1);
    expect(hostedReads[0]?.headers.authorization).toBe(`Bearer ${HOSTED_HBT}`);

    // The duplicate direct row must never perform a token exchange or read.
    expect(directHits).toEqual([]);
    const allTraffic = JSON.stringify(stack.requests);
    expect(allTraffic).not.toContain(DIRECT_SECRET_CANARY);
    expect(result.stdout + result.stderr).not.toContain(DIRECT_SECRET_CANARY);
  }, 60_000);
});
