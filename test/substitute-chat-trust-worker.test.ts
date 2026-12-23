import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getBot } from '../src/bot-registry.js';
import { assertSubstituteReadOnlyExecutionPolicy, resolveSubstituteReadOnlyLaunchPolicy } from '../src/core/substitute-read-only-runtime.js';
import { createDetachedSubstituteChatTrustResolver } from '../src/services/substitute-chat-trust.js';

const APP_ID = 'cli_substitute_unregistered_worker';
const CHAT_ID = 'oc_substitute_internal';

describe('substitute chat trust in an unregistered worker', () => {
  let server: Server;
  let baseUrl = '';
  let root = '';
  let now = 0;
  let external = false;

  beforeAll(async () => {
    server = createServer((req, res) => {
      req.resume();
      const path = new URL(req.url ?? '/', 'http://fixture.local').pathname;
      res.setHeader('content-type', 'application/json');
      if (req.method === 'POST' && path === '/open-apis/auth/v3/tenant_access_token/internal') {
        res.end(JSON.stringify({ code: 0, tenant_access_token: 'fixture-tenant-token', expire: 7200 }));
        return;
      }
      if (req.method === 'GET' && path === `/open-apis/im/v1/chats/${CHAT_ID}`) {
        res.end(JSON.stringify({ code: 0, data: { chat_mode: 'group', external } }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ code: 404, msg: 'unexpected fixture request' }));
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'botmux-substitute-worker-trust-'));
    now = 0;
    external = false;
    vi.stubEnv('BOTS_CONFIG', join(root, 'bots.json'));
    writeFileSync(process.env.BOTS_CONFIG!, JSON.stringify([{
      larkAppId: APP_ID,
      larkAppSecret: 'fixture-secret',
      cliId: 'claude-code',
      openApiBaseUrl: baseUrl,
    }]));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });

  it('reproves internal trust without registerBot and enforces a later external transition', async () => {
    // A worker loads bots.json but deliberately does not populate the daemon's
    // process-local registry. The trust lookup must still use its own client.
    expect(() => getBot(APP_ID)).toThrow('Bot not registered');
    const resolveTrust = createDetachedSubstituteChatTrustResolver({ now: () => now, warn: vi.fn() });
    const marker = { schemaVersion: 1 as const, external: false, trust: 'internal' as const };
    const current = () => resolveTrust(APP_ID, CHAT_ID);

    await expect(assertSubstituteReadOnlyExecutionPolicy(marker, current)).resolves.toBeUndefined();
    await expect(resolveSubstituteReadOnlyLaunchPolicy(marker, current)).resolves.toEqual({ marker, downgraded: false });

    now = 61_001;
    external = true;
    await expect(assertSubstituteReadOnlyExecutionPolicy(marker, current))
      .rejects.toThrow('substitute_read_only_chat_trust_changed');
    await expect(resolveSubstituteReadOnlyLaunchPolicy(marker, current)).resolves.toEqual({
      marker: { schemaVersion: 1, external: true, trust: 'external' }, downgraded: true,
    });
    expect(() => getBot(APP_ID)).toThrow('Bot not registered');
  });
});
