import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { parseAuthRequestArgs } from '../src/cli/auth-request.js';
import { startIpcServer, setIpcAuthSecret, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import { prepareLarkToolEnv, type LarkToolBinding } from '../src/core/lark-tool-binding.js';
import { clearLarkToolDelegations } from '../src/core/lark-tool-delegation.js';
import * as workerPool from '../src/core/worker-pool.js';
import * as bots from '../src/bot-registry.js';
import * as identities from '../src/im/lark/identity-cache.js';
import * as tokens from '../src/utils/user-token.js';
import { readProcessStartIdentity } from '../src/utils/process-identity.js';
import { config } from '../src/config.js';
import { parseTriggerUserAuthConfig } from '../src/services/trigger-user-auth.js';
import type { TrustedCaller } from '../src/types.js';

describe('parseAuthRequestArgs — check subcommand', () => {
  it('parses auth check with --scope, --json, and --allow-unknown / --force', () => {
    expect(parseAuthRequestArgs(['check', '--scope', 'im:chat.members:write_only, im:message:readonly im:chat.members:write_only', '--json']))
      .toEqual({ help: false, command: 'check', scopes: ['im:chat.members:write_only', 'im:message:readonly'], allowUnknown: false });
    expect(parseAuthRequestArgs(['check', '--scope', 'custom:scope:read', '--allow-unknown']))
      .toEqual({ help: false, command: 'check', scopes: ['custom:scope:read'], allowUnknown: true });
    expect(parseAuthRequestArgs(['check', '--scope', 'custom:scope:read', '--force']))
      .toEqual({ help: false, command: 'check', scopes: ['custom:scope:read'], allowUnknown: true });
    expect(parseAuthRequestArgs(['check', '--help'])).toEqual({ help: true });
  });

  it.each([
    [['check']],
    [['check', '--json']],
    [['check', '--scope']],
    [['check', '--scope', '   ']],
    [['check', '--scope', 'im:chat:read', '--provider', 'lark-cli']],
    [['check', '--scope', 'im:chat:read', '--request-id', 'req_1']],
    [['check', '--scope', 'im:chat:read', '--unattended']],
  ])('rejects invalid check arguments: %j', (args) => {
    expect(() => parseAuthRequestArgs(args)).toThrow();
  });
});

describe('checkUserTokenScopes (pure read-only local store check)', () => {
  const tokenDir = join(homedir(), '.botmux', 'data');
  const testApp = `cli_authcheck_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  const createdFiles: string[] = [];

  afterEach(() => {
    while (createdFiles.length > 0) {
      rmSync(createdFiles.pop()!, { force: true });
    }
  });

  function writeTokenFile(openId: string, token: Record<string, unknown>): void {
    mkdirSync(tokenDir, { recursive: true, mode: 0o700 });
    const file = join(tokenDir, `user-token-${testApp}-${openId}.json`);
    createdFiles.push(file);
    writeFileSync(file, JSON.stringify({ appId: testApp, brand: 'feishu', openId, ...token }, null, 2), { mode: 0o600 });
  }

  it('returns ready when active or refreshable token records all required scopes without leaking unrelated scopes', () => {
    writeTokenFile('ou_alice', {
      access_token: 'secret-access-token',
      refresh_token: 'secret-refresh-token',
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
      refresh_expires_at: new Date(Date.now() + 86400_000).toISOString(),
      scope: 'im:chat.members:write_only im:message:readonly im:resource offline_access unrelated:secret:scope',
    });

    const result = tokens.checkUserTokenScopes(testApp, 'feishu', 'ou_alice', [
      'im:chat.members:write_only',
      'im:message:readonly',
    ]);
    expect(result.state).toBe('ready');
    expect(result.grantedScopes).toEqual(['im:chat.members:write_only', 'im:message:readonly']);
    expect(result.missingScopes).toEqual([]);
    expect(JSON.stringify(result)).not.toContain('secret-access-token');
    expect(JSON.stringify(result)).not.toContain('unrelated:secret:scope');
  });

  it('returns missing with exact delta when required scopes are absent', () => {
    writeTokenFile('ou_alice', {
      access_token: 'tok',
      refresh_token: 'ref',
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
      scope: 'im:message:readonly im:resource offline_access',
    });

    const result = tokens.checkUserTokenScopes(testApp, 'feishu', 'ou_alice', [
      'im:chat.members:write_only',
      'im:message:readonly',
    ]);
    expect(result).toMatchObject({
      state: 'missing',
      grantedScopes: ['im:message:readonly'],
      missingScopes: ['im:chat.members:write_only'],
    });
  });

  it('fails closed as unknown when stored scope metadata is absent or openId is unusable', () => {
    writeTokenFile('ou_alice', {
      access_token: 'tok',
      refresh_token: 'ref',
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
    });

    expect(tokens.checkUserTokenScopes(testApp, 'feishu', 'ou_alice', ['im:chat.members:write_only']))
      .toMatchObject({ state: 'unknown', grantedScopes: [], missingScopes: ['im:chat.members:write_only'] });
    expect(tokens.checkUserTokenScopes(testApp, 'feishu', '', ['im:chat.members:write_only']))
      .toMatchObject({ state: 'unknown', grantedScopes: [], missingScopes: ['im:chat.members:write_only'] });
  });

  it('returns needs_login when token file is missing or both access and refresh tokens are expired', () => {
    expect(tokens.checkUserTokenScopes(testApp, 'feishu', 'ou_nobody', ['im:chat.members:write_only']))
      .toEqual({ state: 'needs_login', grantedScopes: [], missingScopes: ['im:chat.members:write_only'] });

    writeTokenFile('ou_expired', {
      access_token: 'tok',
      refresh_token: 'ref',
      expires_at: new Date(Date.now() - 3600_000).toISOString(),
      refresh_expires_at: new Date(Date.now() - 1000).toISOString(),
      scope: 'im:chat.members:write_only',
    });
    expect(tokens.checkUserTokenScopes(testApp, 'feishu', 'ou_expired', ['im:chat.members:write_only']))
      .toEqual({ state: 'needs_login', grantedScopes: [], missingScopes: ['im:chat.members:write_only'] });
  });

  it('fails closed as needs_login when expiry timestamps exist but no credential material', () => {
    // A hand-edited/partial file can carry future expiries and scope but no
    // token strings; resolveUserToken() yields null and the check must not say ready.
    writeTokenFile('ou_no_material', {
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
      scope: 'im:chat:read',
    });
    expect(tokens.checkUserTokenScopes(testApp, 'feishu', 'ou_no_material', ['im:chat:read']))
      .toMatchObject({ state: 'needs_login', grantedScopes: [], missingScopes: ['im:chat:read'] });

    writeTokenFile('ou_empty_access', {
      access_token: '',
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
      scope: 'im:chat:read',
    });
    expect(tokens.checkUserTokenScopes(testApp, 'feishu', 'ou_empty_access', ['im:chat:read']))
      .toMatchObject({ state: 'needs_login' });

    // A future refresh_expires_at must not validate an empty refresh_token.
    writeTokenFile('ou_empty_refresh', {
      access_token: 'tok',
      refresh_token: '',
      expires_at: new Date(Date.now() - 3600_000).toISOString(),
      refresh_expires_at: new Date(Date.now() + 86400_000).toISOString(),
      scope: 'im:chat:read',
    });
    expect(tokens.checkUserTokenScopes(testApp, 'feishu', 'ou_empty_refresh', ['im:chat:read']))
      .toMatchObject({ state: 'needs_login' });

    // Composite corruption: empty access_token but a valid refresh token AND a
    // future access expires_at. The resolver short-circuits on the future
    // expiry and hands back an empty access token, so the check must not borrow
    // the refresh branch to report ready.
    writeTokenFile('ou_composite_empty_access', {
      access_token: '',
      refresh_token: 'usable-refresh',
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
      refresh_expires_at: new Date(Date.now() + 86400_000).toISOString(),
      scope: 'im:chat:read',
    });
    expect(tokens.checkUserTokenScopes(testApp, 'feishu', 'ou_composite_empty_access', ['im:chat:read']))
      .toMatchObject({ state: 'needs_login', grantedScopes: [], missingScopes: ['im:chat:read'] });

    // Same composite with a legacy record that has no refresh_expires_at.
    writeTokenFile('ou_composite_no_refresh_expiry', {
      access_token: '',
      refresh_token: 'usable-refresh',
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
      scope: 'im:chat:read',
    });
    expect(tokens.checkUserTokenScopes(testApp, 'feishu', 'ou_composite_no_refresh_expiry', ['im:chat:read']))
      .toMatchObject({ state: 'needs_login' });
  });

  it('keeps the normal refresh-only shape ready when a present access token expired but refresh is valid', () => {
    // The accepted positive path: the stored access string is present but past
    // expiry; a valid refresh token can renew it. This must stay ready.
    writeTokenFile('ou_refresh_only', {
      access_token: 'old-access',
      refresh_token: 'refresh',
      expires_at: new Date(Date.now() - 3600_000).toISOString(),
      refresh_expires_at: new Date(Date.now() + 86400_000).toISOString(),
      scope: 'im:chat:read',
    });
    expect(tokens.checkUserTokenScopes(testApp, 'feishu', 'ou_refresh_only', ['im:chat:read']))
      .toMatchObject({ state: 'ready', grantedScopes: ['im:chat:read'], missingScopes: [] });

    // Legacy refresh metadata: no refresh_expires_at but a refresh token.
    writeTokenFile('ou_refresh_legacy', {
      access_token: 'old-access',
      refresh_token: 'refresh',
      expires_at: new Date(Date.now() - 3600_000).toISOString(),
      scope: 'im:chat:read',
    });
    expect(tokens.checkUserTokenScopes(testApp, 'feishu', 'ou_refresh_legacy', ['im:chat:read']))
      .toMatchObject({ state: 'ready' });

    // Empty access material but the access expiry is already past: the real
    // resolver skips its future-expiry short-circuit and refreshes successfully,
    // so this stays ready (both refresh metadata forms).
    for (const [openId, refreshExpiry] of [
      ['ou_empty_access_expired_future_refresh', new Date(Date.now() + 86400_000).toISOString()],
      ['ou_empty_access_expired_legacy_refresh', undefined],
    ] as const) {
      writeTokenFile(openId, {
        access_token: '',
        refresh_token: 'usable-refresh',
        expires_at: new Date(Date.now() - 3600_000).toISOString(),
        ...(refreshExpiry ? { refresh_expires_at: refreshExpiry } : {}),
        scope: 'im:chat:read',
      });
      expect(tokens.checkUserTokenScopes(testApp, 'feishu', openId, ['im:chat:read']))
        .toMatchObject({ state: 'ready', grantedScopes: ['im:chat:read'], missingScopes: [] });
    }
  });

  it('accepts legacy broad im:chat as satisfying im:chat:read, but never the reverse or a prefix overreach', () => {
    writeTokenFile('ou_legacy_chat', {
      access_token: 'tok',
      refresh_token: 'ref',
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
      refresh_expires_at: new Date(Date.now() + 86400_000).toISOString(),
      scope: 'im:chat',
    });
    const legacyRead = tokens.checkUserTokenScopes(testApp, 'feishu', 'ou_legacy_chat', ['im:chat:read']);
    expect(legacyRead).toMatchObject({ state: 'ready', grantedScopes: ['im:chat:read'], missingScopes: [] });

    // A broad grant must not cover newer granular write/member scopes.
    for (const required of ['im:chat:create', 'im:chat.members:read', 'im:chat.members:write_only']) {
      expect(tokens.checkUserTokenScopes(testApp, 'feishu', 'ou_legacy_chat', [required]).state).toBe('missing');
    }

    // The reverse direction: a narrow im:chat:read grant does not satisfy broad im:chat.
    writeTokenFile('ou_narrow_chat', {
      access_token: 'tok',
      refresh_token: 'ref',
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
      scope: 'im:chat:read',
    });
    const reverse = tokens.checkUserTokenScopes(testApp, 'feishu', 'ou_narrow_chat', ['im:chat']);
    expect(reverse).toMatchObject({ state: 'missing', grantedScopes: [], missingScopes: ['im:chat'] });
  });
});

describe('POST /api/sessions/:sessionId/auth-check IPC route', () => {
  const BOT_CALLER: TrustedCaller = {
    requestUserOpenId: 'ou_sourcebot',
    requestUserUnionId: 'on_sourcebot',
    requestLarkAppId: 'cli_target',
    senderType: 'bot',
    botOwner: {
      openId: 'ou_owner',
      unionId: 'on_owner',
      email: 'owner@example.com',
      source: 'bot_config',
    },
  };

  let dir: string;
  let previousDataDir: string;
  let ipc: IpcServerHandle | undefined;
  let binding: LarkToolBinding;
  let session: any;
  let botConfig: any;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'botmux-ipc-auth-check-'));
    previousDataDir = config.session.dataDir;
    config.session.dataDir = dir;
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const fake = join(bin, 'lark-cli');
    writeFileSync(fake, '#!/bin/sh\nexit 0\n');
    chmodSync(fake, 0o755);
    binding = prepareLarkToolEnv({
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir },
      dataDir: dir,
      sessionId: 'tool-session',
      appId: 'cli_target',
      brand: 'feishu',
    });
    session = {
      session: { sessionId: 'tool-session', status: 'active' },
      larkAppId: 'cli_target',
      chatId: 'oc_chat',
      chatType: 'group',
      worker: { pid: process.pid, killed: false },
      workerGeneration: 1,
      localProcessAttestation: {
        backendType: 'pty',
        workerGeneration: 1,
        cliPid: process.pid,
        cliProcStart: readProcessStartIdentity(process.pid),
      },
      managedTurnOrigin: {
        turnId: 'om_turn',
        capability: 'cap',
        callerOpenId: 'ou_human',
        preexistingProcessIdentities: [`${process.pid}:${readProcessStartIdentity(process.pid)}`],
      },
    };
    botConfig = {
      larkAppId: 'cli_target',
      larkAppSecret: 'target-secret',
      brand: 'feishu',
      triggerUserAuth: parseTriggerUserAuthConfig({
        enabled: true,
        capabilities: ['lark-user'],
        credentialSource: 'local',
        allowBotActorOwner: false,
      }),
    };
    vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => id === 'tool-session' ? session : undefined);
    vi.spyOn(bots, 'getBot').mockImplementation(() => ({
      config: botConfig,
      resolvedAllowedUsers: [],
      resolvedBlockedUsers: [],
    }) as any);
    vi.spyOn(identities, 'resolveVerifiedUserIdentity').mockImplementation(async (_appId, openId) =>
      openId === 'ou_human' || openId === 'ou_owner'
        ? { openId, type: 'user', email: `${openId}@example.com` } as any
        : { openId, type: 'bot' } as any,
    );
    setIpcAuthSecret('host-test-key');
    ipc = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
  });

  afterEach(async () => {
    clearLarkToolDelegations(dir, 'tool-session');
    await ipc?.close();
    ipc = undefined;
    config.session.dataDir = previousDataDir;
    setIpcAuthSecret(null);
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  const postCheck = (body: Record<string, unknown>) =>
    fetch(`http://127.0.0.1:${ipc!.port}/api/sessions/tool-session/auth-check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-botmux-lark-session': binding.accessKey },
      body: JSON.stringify(body),
    });

  it('returns ready for verified human turn and missing when scopes are absent without starting OAuth', async () => {
    const startOAuth = vi.spyOn(tokens, 'requestUserAuthorization');
    const spy = vi.spyOn(tokens, 'checkUserTokenScopes').mockReturnValue({
      state: 'ready',
      grantedScopes: ['im:chat.members:write_only'],
      missingScopes: [],
    });

    const readyRes = await postCheck({ scopes: ['im:chat.members:write_only'] });
    expect(readyRes.status).toBe(200);
    expect(await readyRes.json()).toEqual({
      ok: true,
      status: 'ready',
      credentialSource: 'local',
      requestedScopes: ['im:chat.members:write_only'],
      grantedScopes: ['im:chat.members:write_only'],
      missingScopes: [],
    });
    expect(spy).toHaveBeenCalledWith('cli_target', 'feishu', 'ou_human', ['im:chat.members:write_only']);

    spy.mockReturnValue({
      state: 'missing',
      grantedScopes: [],
      missingScopes: ['im:chat.members:write_only'],
    });
    const missingRes = await postCheck({ scopes: ['im:chat.members:write_only'] });
    expect(missingRes.status).toBe(200);
    expect(await missingRes.json()).toEqual({
      ok: true,
      status: 'missing',
      credentialSource: 'local',
      requestedScopes: ['im:chat.members:write_only'],
      grantedScopes: [],
      missingScopes: ['im:chat.members:write_only'],
    });
    expect(startOAuth).not.toHaveBeenCalled();
  });

  it('respects allowBotActorOwner on bound bot turns and resolves the promoted owner openId', async () => {
    session.managedTurnOrigin.callerOpenId = 'ou_sourcebot';
    session.managedTurnOrigin.trustedCaller = BOT_CALLER;
    const spy = vi.spyOn(tokens, 'checkUserTokenScopes').mockReturnValue({
      state: 'ready',
      grantedScopes: ['im:chat.members:write_only'],
      missingScopes: [],
    });

    const refused = await postCheck({ scopes: ['im:chat.members:write_only'] });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ ok: false, error: 'current_actor_unverified' });

    botConfig.triggerUserAuth = parseTriggerUserAuthConfig({
      enabled: true,
      capabilities: ['lark-user'],
      credentialSource: 'local',
      allowBotActorOwner: true,
    });
    const allowed = await postCheck({ scopes: ['im:chat.members:write_only'] });
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toMatchObject({ ok: true, status: 'ready', missingScopes: [] });
    expect(spy).toHaveBeenCalledWith('cli_target', 'feishu', 'ou_owner', ['im:chat.members:write_only']);
  });

  it('reports unavailable honestly when credentialSource is platform-only', async () => {
    botConfig.triggerUserAuth = parseTriggerUserAuthConfig({
      enabled: true,
      capabilities: ['lark-user'],
      credentialSource: 'platform',
    });
    const res = await postCheck({ scopes: ['im:chat.members:write_only'] });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      status: 'unavailable',
      reason: 'platform_scopes_unverifiable',
      credentialSource: 'platform',
      requestedScopes: ['im:chat.members:write_only'],
      grantedScopes: [],
      missingScopes: ['im:chat.members:write_only'],
    });
  });

  it('rejects empty scopes, forged identity fields, and unknown scopes without allowUnknown', async () => {
    expect((await postCheck({ scopes: [] })).status).toBe(400);
    expect((await postCheck({ scopes: ['im:chat.members:write_only'], callerOpenId: 'ou_other' })).status).toBe(400);
    const unknown = await postCheck({ scopes: ['im:chat:raed'] });
    expect(unknown.status).toBe(400);
    expect((await unknown.json() as any).error).toBe('unknown_scopes');
  });
});
