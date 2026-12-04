import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  API_TOKEN_PREFIX,
  apiTokenAuthSessionId,
  createApiToken,
  handleDashboardApiTokensRoute,
  isApiTokenLive,
  listApiTokens,
  parseApiTokenAuthSessionId,
  parseApiTokenScopes,
  parseApiTokenTtlMs,
  resolveApiTokenRequestGate,
  revokeApiToken,
  verifyApiToken,
} from '../src/dashboard/api-tokens.js';
import { handleDashboardTriggerApi } from '../src/dashboard/trigger-api.js';
import { runApiTokenCommand } from '../src/cli/api-token-command.js';
import { UnsafeHostAuthorityFileError } from '../src/platform/secure-host-file.js';

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-api-tokens-'));
  chmodSync(dir, 0o700);
  return dir;
}

async function startTempServer(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((err) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: String(err) }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('failed to bind temp server');
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('dashboard scoped API tokens', () => {
  let root: string;
  let tokensPath: string;
  let nowMs: number;

  beforeEach(() => {
    root = makeTempDir();
    tokensPath = join(root, '.api-tokens.json');
    nowMs = 1_750_000_000_000;
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('persists only SHA-256 hashes with 0600 permissions and verifies/revokes cleanly', () => {
    const created = createApiToken({
      name: 'ci-relay',
      scopes: ['status:read', 'trigger'],
      ttl: '180d',
      tokensPath,
      now: () => nowMs,
    });

    expect(created.token.startsWith(`${API_TOKEN_PREFIX}${created.record.id}_`)).toBe(true);
    expect(created.record.status).toBe('active');
    expect(created.record.scopes).toEqual(['status:read', 'trigger']);
    expect(created.record.expiresAt).toBe(nowMs + 180 * 24 * 60 * 60 * 1000);

    // File must be 0600 and never contain plaintext secret.
    if (process.platform !== 'win32') {
      expect(statSync(tokensPath).mode & 0o777).toBe(0o600);
    }
    const rawDisk = readFileSync(tokensPath, 'utf8');
    expect(rawDisk).not.toContain(created.token);
    expect(rawDisk).not.toContain(created.token.split('_').slice(2).join('_'));

    // Listing never leaks tokenHash or plaintext.
    const listed = listApiTokens({ tokensPath, now: () => nowMs });
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      id: created.record.id,
      name: 'ci-relay',
      status: 'active',
      scopes: ['status:read', 'trigger'],
    });
    expect('tokenHash' in listed[0]).toBe(false);

    // Valid token verifies and reports live; mutated secret fails closed.
    const ok = verifyApiToken(created.token, { tokensPath, now: () => nowMs });
    expect(ok).toEqual({
      ok: true,
      token: {
        id: created.record.id,
        name: 'ci-relay',
        scopes: ['status:read', 'trigger'],
        createdAt: nowMs,
        expiresAt: created.record.expiresAt,
      },
    });
    expect(isApiTokenLive(created.record.id, { tokensPath, now: () => nowMs })).toBe(true);
    expect(verifyApiToken(`${created.token}x`, { tokensPath, now: () => nowMs })).toEqual({
      ok: false,
      reason: 'invalid',
    });

    // Revocation takes effect immediately and is idempotent.
    const rev1 = revokeApiToken({ id: created.record.id, tokensPath, now: () => nowMs + 1000 });
    expect(rev1).toEqual({ found: true, revoked: true, alreadyRevoked: false, id: created.record.id });
    const rev2 = revokeApiToken({ id: created.record.id, tokensPath, now: () => nowMs + 2000 });
    expect(rev2).toEqual({ found: true, revoked: true, alreadyRevoked: true, id: created.record.id });

    expect(verifyApiToken(created.token, { tokensPath, now: () => nowMs + 2000 })).toEqual({
      ok: false,
      reason: 'revoked',
    });
    expect(isApiTokenLive(created.record.id, { tokensPath, now: () => nowMs + 2000 })).toBe(false);
    expect(listApiTokens({ tokensPath, now: () => nowMs + 2000 })[0].status).toBe('revoked');
  });

  it('enforces exact expiry boundary, non-expiring TTL, and pruned revoked tokens never resurrect', () => {
    const shortLived = createApiToken({
      name: 'short',
      scopes: ['status:read'],
      ttl: '1h',
      tokensPath,
      now: () => nowMs,
    });
    const expiresAt = shortLived.record.expiresAt!;

    expect(verifyApiToken(shortLived.token, { tokensPath, now: () => expiresAt - 1 }).ok).toBe(true);
    expect(isApiTokenLive(shortLived.record.id, { tokensPath, now: () => expiresAt - 1 })).toBe(true);

    expect(verifyApiToken(shortLived.token, { tokensPath, now: () => expiresAt })).toEqual({
      ok: false,
      reason: 'expired',
    });
    expect(isApiTokenLive(shortLived.record.id, { tokensPath, now: () => expiresAt })).toBe(false);
    expect(listApiTokens({ tokensPath, now: () => expiresAt })[0].status).toBe('expired');

    // Revoke and advance 31 days so subsequent creation prunes the old record.
    const oldToken = createApiToken({
      name: 'old-revoked',
      scopes: ['status:read'],
      ttl: 'never',
      tokensPath,
      now: () => nowMs,
    });
    expect(oldToken.record.expiresAt).toBeNull();
    revokeApiToken({ id: oldToken.record.id, tokensPath, now: () => nowMs + 1000 });

    const thirtyOneDaysLater = nowMs + 31 * 24 * 60 * 60 * 1000;
    createApiToken({
      name: 'fresh',
      scopes: ['status:read'],
      ttl: 'never',
      tokensPath,
      now: () => thirtyOneDaysLater,
    });

    // Replaying the pruned revoked token stays rejected.
    expect(verifyApiToken(oldToken.token, { tokensPath, now: () => thirtyOneDaysLater })).toEqual({
      ok: false,
      reason: 'invalid',
    });
  });

  it('fails closed on symlinked token store and rejects invalid scopes/TTL', () => {
    const decoy = join(root, 'decoy.json');
    writeFileSync(decoy, '{"version":1,"tokens":[]}', { mode: 0o600 });
    symlinkSync(decoy, tokensPath);

    expect(() => createApiToken({ name: 'bad', tokensPath })).toThrow(UnsafeHostAuthorityFileError);
    expect(verifyApiToken(`${API_TOKEN_PREFIX}tok_0123456789abcdef_aaaaaaaaaaaaaaaaaaaaaaaa`, { tokensPath }))
      .toEqual({ ok: false, reason: 'store_error' });
    expect(isApiTokenLive('tok_0123456789abcdef', { tokensPath })).toBe(false);

    expect(() => parseApiTokenScopes([])).toThrow();
    expect(() => parseApiTokenScopes(['admin'])).toThrow();
    expect(() => parseApiTokenTtlMs('10m')).toThrow();
    expect(() => parseApiTokenTtlMs('400d')).toThrow();
    expect(parseApiTokenTtlMs('never')).toBeNull();
  });

  it('enforces positive route allow-list and strict scope separation', () => {
    const statusOnly = createApiToken({ name: 'monitor', scopes: ['status:read'], tokensPath, now: () => nowMs });
    const sessionsOnly = createApiToken({ name: 'observer', scopes: ['sessions:read'], tokensPath, now: () => nowMs });
    const triggerOnly = createApiToken({ name: 'relay', scopes: ['trigger'], tokensPath, now: () => nowMs });
    const triggerHost = createApiToken({ name: 'host-relay', scopes: ['trigger:host'], tokensPath, now: () => nowMs });

    // No Bearer header -> none (normal Dashboard auth takes over).
    expect(resolveApiTokenRequestGate({
      method: 'GET',
      pathname: '/api/bots',
      authorizationHeader: undefined,
      tokensPath,
      now: () => nowMs,
    })).toEqual({ kind: 'none' });

    // Bad Bearer header -> deny401 (never falls through).
    expect(resolveApiTokenRequestGate({
      method: 'GET',
      pathname: '/api/bots',
      authorizationHeader: 'Bearer not-a-valid-token',
      tokensPath,
      now: () => nowMs,
    })).toEqual({ kind: 'deny401', error: 'api_token_invalid' });

    // status:read allows bots/summary/groups, denies sessions/trigger/settings/tokens.
    for (const path of ['/api/bots', '/api/dashboard/v1/summary', '/api/groups']) {
      const res = resolveApiTokenRequestGate({
        method: 'GET',
        pathname: path,
        authorizationHeader: `Bearer ${statusOnly.token}`,
        tokensPath,
        now: () => nowMs,
      });
      expect(res.kind).toBe('allow');
    }
    for (const [method, path] of [
      ['GET', '/api/sessions'],
      ['GET', '/api/settings'],
      ['GET', '/api/schedules'],
      ['GET', '/api/tokens'],
      ['POST', '/api/tokens'],
      ['POST', '/api/trigger'],
      ['PUT', '/api/bots/cli_a/quota-fallback'],
      ['POST', '/__cli/current'],
    ] as const) {
      const res = resolveApiTokenRequestGate({
        method,
        pathname: path,
        authorizationHeader: `Bearer ${statusOnly.token}`,
        tokensPath,
        now: () => nowMs,
      });
      expect(res.kind, `${method} ${path} should be denied for status:read`).toBe('deny403');
    }

    // sessions:read allows /api/sessions, /events, trigger-result; denies write-link/control/turns/trigger.
    for (const path of ['/api/sessions', '/events', '/api/sessions/sess-1/trigger-result']) {
      const res = resolveApiTokenRequestGate({
        method: 'GET',
        pathname: path,
        authorizationHeader: `Bearer ${sessionsOnly.token}`,
        tokensPath,
        now: () => nowMs,
      });
      expect(res.kind).toBe('allow');
      if (res.kind === 'allow') {
        expect(parseApiTokenAuthSessionId(res.authSessionId)).toBe(sessionsOnly.record.id);
      }
    }
    for (const [method, path] of [
      ['GET', '/api/sessions/sess-1/write-link'],
      ['GET', '/api/sessions/sess-1/turns'],
      ['POST', '/api/sessions/sess-1/control/takeover'],
      ['POST', '/api/sessions/create'],
      ['POST', '/api/trigger'],
    ] as const) {
      expect(resolveApiTokenRequestGate({
        method,
        pathname: path,
        authorizationHeader: `Bearer ${sessionsOnly.token}`,
        tokensPath,
        now: () => nowMs,
      }).kind).toBe('deny403');
    }

    // trigger allows POST /api/trigger with allowOwnerActor=false + GET trigger-result.
    const trigGate = resolveApiTokenRequestGate({
      method: 'POST',
      pathname: '/api/trigger',
      authorizationHeader: `Bearer ${triggerOnly.token}`,
      tokensPath,
      now: () => nowMs,
    });
    expect(trigGate.kind).toBe('allow');
    if (trigGate.kind === 'allow') expect(trigGate.allowOwnerActor).toBe(false);
    expect(resolveApiTokenRequestGate({
      method: 'GET',
      pathname: '/api/sessions/sess-1/trigger-result',
      authorizationHeader: `Bearer ${triggerOnly.token}`,
      tokensPath,
      now: () => nowMs,
    }).kind).toBe('allow');

    // trigger:host grants allowOwnerActor=true ONLY on POST /api/trigger.
    const hostGate = resolveApiTokenRequestGate({
      method: 'POST',
      pathname: '/api/trigger',
      authorizationHeader: `Bearer ${triggerHost.token}`,
      tokensPath,
      now: () => nowMs,
    });
    expect(hostGate.kind).toBe('allow');
    if (hostGate.kind === 'allow') expect(hostGate.allowOwnerActor).toBe(true);
    expect(resolveApiTokenRequestGate({
      method: 'GET',
      pathname: '/api/settings',
      authorizationHeader: `Bearer ${triggerHost.token}`,
      tokensPath,
      now: () => nowMs,
    }).kind).toBe('deny403');
  });

  it('enforces trigger vs trigger:host boundary over real HTTP for actor/runAs/workingDir', async () => {
    const triggerOnly = createApiToken({ name: 'relay', scopes: ['trigger'], tokensPath, now: () => nowMs });
    const triggerHost = createApiToken({ name: 'host-relay', scopes: ['trigger:host'], tokensPath, now: () => nowMs });
    const forwarded: Array<{ botId: string; path: string }> = [];

    const srv = await startTempServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const gate = resolveApiTokenRequestGate({
        method: req.method ?? 'GET',
        pathname: url.pathname,
        authorizationHeader: req.headers.authorization,
        tokensPath,
        now: () => nowMs,
      });
      if (gate.kind !== 'allow') {
        res.writeHead(gate.kind === 'deny403' ? 403 : 401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: gate.kind === 'none' ? 'login_required' : gate.error }));
        return;
      }
      await handleDashboardTriggerApi(req, res, {
        proxyToDaemon: async (botId, daemonPath) => {
          forwarded.push({ botId, path: daemonPath });
          return new Response(JSON.stringify({ ok: true, triggerId: 'trg_test', action: 'delivered' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      }, gate.allowOwnerActor);
    });

    try {
      const baseTrigger = {
        source: { type: 'webhook', connectorId: 'relay-1', requestId: 'req_1', receivedAt: '2026-12-05T00:00:00.000Z' },
        target: { kind: 'turn', botId: 'cli_bot_a', chatId: 'oc_1' },
        envelope: {
          format: 'botmux.webhook.v1',
          sourceName: 'relay',
          trusted: false,
          headers: {},
          body: 'hello',
          summary: 'hello',
        },
      };

      // Plain trigger with `trigger` scope succeeds.
      const r1 = await fetch(`${srv.baseUrl}/api/trigger`, {
        method: 'POST',
        headers: { authorization: `Bearer ${triggerOnly.token}`, 'content-type': 'application/json' },
        body: JSON.stringify(baseTrigger),
      });
      expect(r1.status).toBe(200);
      expect(forwarded).toEqual([{ botId: 'cli_bot_a', path: '/api/trigger' }]);

      // `trigger` scope cannot pass actor, runAs, or options.workingDir.
      for (const extra of [
        { actor: 'owner' },
        { runAs: 'user@example.com' },
        { options: { workingDir: '/tmp/custom' } },
      ]) {
        const denied = await fetch(`${srv.baseUrl}/api/trigger`, {
          method: 'POST',
          headers: { authorization: `Bearer ${triggerOnly.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ ...baseTrigger, ...extra }),
        });
        expect(denied.status).toBe(403);
        expect((await denied.json() as any).errorCode).toBe('actor_not_allowed');
      }

      // `trigger:host` scope permits options.workingDir -> routes to /api/trigger/host.
      const rHost = await fetch(`${srv.baseUrl}/api/trigger`, {
        method: 'POST',
        headers: { authorization: `Bearer ${triggerHost.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ ...baseTrigger, options: { workingDir: '/tmp/custom' } }),
      });
      expect(rHost.status).toBe(200);
      expect(forwarded[forwarded.length - 1]).toEqual({ botId: 'cli_bot_a', path: '/api/trigger/host' });
    } finally {
      await srv.close();
    }
  });

  it('serves legacy-owner-only HTTP management API and fires onRevoked callback', async () => {
    const revokedIds: string[] = [];
    let legacyOwner = true;
    let csrfOk = true;

    const srv = await startTempServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const handled = await handleDashboardApiTokensRoute(req, res, url, {
        legacyOwner,
        csrfValid: () => {
          if (!csrfOk) {
            res.writeHead(403, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'missing_csrf' }));
            return false;
          }
          return true;
        },
        tokensPath,
        onRevoked: (id) => revokedIds.push(id),
        now: () => nowMs,
      });
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });

    try {
      // Non-owner is refused on GET/POST/DELETE.
      legacyOwner = false;
      expect((await fetch(`${srv.baseUrl}/api/tokens`)).status).toBe(403);
      legacyOwner = true;

      // Missing CSRF blocks POST.
      csrfOk = false;
      expect((await fetch(`${srv.baseUrl}/api/tokens`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'web-created' }),
      })).status).toBe(403);
      csrfOk = true;

      // Create -> List -> Revoke over HTTP.
      const createRes = await fetch(`${srv.baseUrl}/api/tokens`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'web-created', scopes: ['status:read'], ttl: '30d' }),
      });
      expect(createRes.status).toBe(201);
      const created = await createRes.json() as any;
      expect(created.ok).toBe(true);
      expect(created.token.startsWith(API_TOKEN_PREFIX)).toBe(true);

      const listRes = await fetch(`${srv.baseUrl}/api/tokens`);
      expect(listRes.status).toBe(200);
      const listed = await listRes.json() as any;
      expect(listed.tokens).toHaveLength(1);
      expect(listed.tokens[0].id).toBe(created.record.id);

      const delRes = await fetch(`${srv.baseUrl}/api/tokens/${created.record.id}`, { method: 'DELETE' });
      expect(delRes.status).toBe(200);
      expect(revokedIds).toEqual([created.record.id]);
      expect(apiTokenAuthSessionId(created.record.id)).toBe(`api-token:${created.record.id}`);

      // Revoking unknown valid-format ID returns 404.
      const missingRes = await fetch(`${srv.baseUrl}/api/tokens/tok_0000000000000000`, { method: 'DELETE' });
      expect(missingRes.status).toBe(404);
    } finally {
      await srv.close();
    }
  });

  it('supports CLI create, list, and revoke with dashboard sync callback', async () => {
    const out: string[] = [];
    const errs: string[] = [];
    let synced = 0;
    const deps = {
      tokensPath,
      botmuxDir: root,
      now: () => nowMs,
      stdout: (line: string) => out.push(line),
      stderr: (line: string) => errs.push(line),
      notifyRevoked: async () => { synced += 1; },
    };

    const c1 = await runApiTokenCommand(['create', '--name', 'cli-relay', '--scopes', 'status:read,trigger', '--ttl', '180d', '--json'], deps);
    expect(c1).toBe(0);
    const created = JSON.parse(out.join('\n'));
    expect(created.ok).toBe(true);
    expect(created.record.scopes).toEqual(['status:read', 'trigger']);

    out.length = 0;
    const c2 = await runApiTokenCommand(['list', '--json'], deps);
    expect(c2).toBe(0);
    const listed = JSON.parse(out.join('\n'));
    expect(listed.tokens).toHaveLength(1);
    expect(listed.tokens[0].id).toBe(created.record.id);

    out.length = 0;
    const c3 = await runApiTokenCommand(['revoke', created.record.id, '--json'], deps);
    expect(c3).toBe(0);
    expect(JSON.parse(out.join('\n')).revoked).toBe(true);
    expect(synced).toBe(1);

    // Missing --name returns exit code 2.
    out.length = 0;
    errs.length = 0;
    expect(await runApiTokenCommand(['create'], deps)).toBe(2);
    expect(errs.length).toBeGreaterThan(0);
  });
});
