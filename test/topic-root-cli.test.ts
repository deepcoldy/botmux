import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnTsScript } from './helpers/ts-runner.js';

const APP = 'cli_topic_root_live';
let root: string;
let dataDir: string;
let server: Server;
let messageRequests: URLSearchParams[];

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'topic-root-cli-'));
  dataDir = join(root, 'data');
  mkdirSync(join(dataDir, 'queues'), { recursive: true });
  writeFileSync(join(dataDir, 'queues/om_root.jsonl'),
    JSON.stringify({ messageId: 'om_message', content: 'legacy topic body', createTime: 1000 }) + '\n');
  messageRequests = [];
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      const url = req.url ?? '';
      if (req.method === 'POST' && url.includes('tenant_access_token')) {
        res.end(JSON.stringify({ code: 0, tenant_access_token: 'fixture-token', expire: 3600 }));
        return;
      }
      if (req.method === 'GET' && url.startsWith('/open-apis/im/v1/messages')) {
        const params = new URL(url, 'http://fixture.local').searchParams;
        messageRequests.push(params);
        res.end(JSON.stringify({ code: 0, data: { items: [{ message_id: 'om_root', thread_id: 'omt_legacy', root_id: null }] } }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ code: 404, msg: 'unexpected fixture request', raw }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
});

async function run(args: string[], extraEnv: Record<string, string> = {}) {
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  const bots = join(root, 'bots.json');
  writeFileSync(bots, JSON.stringify([{
    larkAppId: APP, larkAppSecret: 'fixture-secret', cliId: 'claude-code', allowedUsers: [],
    openApiBaseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  }]));
  const env: Record<string, string> = { PATH: process.env.PATH! };
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('BOTMUX_') && !['BOTS_CONFIG', 'SESSION_DATA_DIR'].includes(key) && value !== undefined) env[key] = value;
  }
  Object.assign(env, {
    HOME: home, USERPROFILE: home, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: bots,
    BOTMUX_TOPIC_SEARCH: '1', BOTMUX_LARK_APP_ID: APP, BOTMUX_CHAT_ID: 'oc_real', ...extraEnv,
  });
  const child = spawnTsScript(fileURLToPath(new URL('../src/cli.ts', import.meta.url)), args, {
    env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '', err = '';
  child.stdout!.on('data', chunk => { out += chunk; });
  child.stderr!.on('data', chunk => { err += chunk; });
  const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
  const code = await new Promise<number | null>(resolve => child.once('close', resolve));
  clearTimeout(timer);
  return { code, out, err };
}

describe('topic show native thread root resolution', () => {
  it('registers the live bot and resolves through the real CLI without a resolver injection', async () => {
    expect((await run(['topic', 'reindex'])).code).toBe(0);
    const result = await run(['topic', 'show', 'omt_legacy']);
    expect(result.code, result.err + result.out).toBe(0);
    const lines = result.out.trim().split('\n');
    const value = JSON.parse(lines.at(-1)!);
    expect(value.topic).toMatchObject({ anchor: 'om_root' });
    expect(messageRequests).toHaveLength(1);
    expect(Object.fromEntries(messageRequests[0]!)).toMatchObject({
      container_id_type: 'thread', container_id: 'omt_legacy', sort_type: 'ByCreateTimeAsc', page_size: '1',
    });
  }, 30_000);

  it('keeps local root-message queries available without using the network resolver', async () => {
    expect((await run(['topic', 'reindex'])).code).toBe(0);
    const result = await run(['topic', 'show', 'om_root'], { BOTMUX_CHAT_ID: 'http_wait_local_only' });
    expect(result.code, result.err + result.out).toBe(0);
    expect(messageRequests).toEqual([]);
  }, 30_000);
});
