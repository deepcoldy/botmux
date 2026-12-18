/**
 * Platform-backed credential source at the decision layer.
 *
 * The matrix under test (docs/lark-tool-identity.md, 凭据来源):
 *   local            → platform never consulted
 *   auto + unbound   → today's local path (incl. auto-started local login)
 *   auto + bound     → platform grant or a refusal (no local HOME read, no
 *                      local login started)
 *   platform         → platform grant or refusal; local never consulted
 *
 * Run:  npx vitest run --project unit test/turn-cli-identity-platform.test.ts
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../src/utils/user-token.js', () => ({
  // im/lark/client.ts imports this (attachment download); bun rejects a mock
  // missing an imported export at link time.
  resolveUserTokenWithScopes: vi.fn(async () => null),
  resolveUserToken: vi.fn(async () => null),
  lookupAuthorizedUserName: vi.fn(() => undefined),
  // cli-identity.ts imports this. vitest tolerates a missing mock export; bun
  // rejects the module at link time. Any new user-token import from
  // cli-identity has to be added here too.
  isUsableOpenId: (openId: unknown) => typeof openId === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(openId),
}));
const bytedcliJwts = new Map<string, { cloudJwt: string; codeJwt?: string }>();
const beginBytedcliLogin = vi.fn(async () => ({ authUrl: 'https://cloud.example.test/local-bytedcli', completeToken: 'tok' }));
vi.mock('../src/services/bytedcli-auth.js', () => ({
  renewBytedcliJwts: vi.fn(async () => null),
  mintBytedcliJwts: vi.fn(async (openId: string) => bytedcliJwts.get(openId) ?? null),
  beginBytedcliLogin: (openId: string) => beginBytedcliLogin(openId),
  bytedcliHomeFor: (openId: string) => join(tmpdir(), 'mock-bytedcli-home', openId),
  bytedcliLoginFingerprint: () => undefined,
  bytedcliAccountBindingFingerprint: () => undefined,
  parseEnvelope: () => null,
  serializedCredentialWork: async (_openId: string, run: () => Promise<unknown>) => run(),
}));
const larkHomes = new Map<string, string>();
const resolveLarkCliHomeForTurn = vi.fn(async (openId: string) => larkHomes.get(openId) ?? null);
const beginLarkCliLogin = vi.fn(async () => ({ authUrl: 'https://example.test/local-lark-device' }));
vi.mock('../src/services/lark-cli-auth.js', () => ({
  resolveLarkCliHomeForTurn: (openId: string) => resolveLarkCliHomeForTurn(openId),
  pendingLarkCliChallenge: vi.fn(() => null),
  beginLarkCliLogin: (openId: string) => beginLarkCliLogin(openId),
}));

const { publishTurnCliIdentity } = await import('../src/core/turn-cli-identity.js');
const { sessionIdentityPath, writeSessionIdentity } = await import('../src/core/cli-identity.js');
const { parseTriggerUserAuthConfig } = await import('../src/services/trigger-user-auth.js');
const { __setPlatformCredentialDepsForTest, noteInboundSenderUnionId, noteSenderUnionId, UNION_ID_SHARE_MS } = await import('../src/core/platform-credential-source.js');
const { resolveUserTokenWithScopes: resolveLocalTokenWithScopes } = await import('../src/utils/user-token.js');
const {
  activePlatformScopeFallback,
  rememberPlatformScopeFallback,
  __resetPlatformScopeFallbackForTest,
} = await import('../src/core/lark-scope-fallback.js');

const APP = 'cli_bot';
const ALICE = 'ou_alice';
const SESSION = 'sess-1';
const BINDING = { platformUrl: 'https://platform.example.test', machineToken: 'mt', machineId: 'm-1' };

let dir: string;
let grantCalls: any[];
let grantResponse: any;
let bound: boolean;
let unionIds: Map<string, string | null>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'botmux-turn-identity-platform-'));
  bytedcliJwts.clear();
  larkHomes.clear();
  resolveLarkCliHomeForTurn.mockClear();
  beginLarkCliLogin.mockClear();
  beginBytedcliLogin.mockClear();
  vi.mocked(resolveLocalTokenWithScopes).mockReset().mockResolvedValue(null);
  __resetPlatformScopeFallbackForTest();
  grantCalls = [];
  bound = true;
  unionIds = new Map([[ALICE, 'on_alice']]);
  grantResponse = { ok: false, reason: 'not_authorized', error: 'credential_not_found', authorizeUrl: 'https://platform.example.test/credentials' };
  __setPlatformCredentialDepsForTest({
    readBinding: () => (bound ? BINDING : null),
    resolveUnionId: async (_app, openId) => unionIds.get(openId) ?? null,
    requestGrant: async (req) => { grantCalls.push(req); return typeof grantResponse === 'function' ? grantResponse(req) : grantResponse; },
  });
});
afterEach(() => {
  __setPlatformCredentialDepsForTest(null);
  __resetPlatformScopeFallbackForTest();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

function botConfig(triggerUserAuth: unknown) {
  return {
    larkAppId: APP, larkAppSecret: 'secret', brand: 'feishu' as const,
    triggerUserAuth: parseTriggerUserAuthConfig(triggerUserAuth) ?? undefined,
  } as any;
}
const publish = (config: any, sender: string | undefined, turnId = 'om_t1') =>
  publishTurnCliIdentity({ botConfig: config, sessionDataDir: dir, sessionId: SESSION, senderOpenId: sender, turnId, privateChat: true });
const read = (tool: 'lark-cli' | 'bytedcli') => readFileSync(sessionIdentityPath(dir, SESSION, tool), 'utf8');
const granted = (tool: 'lark-cli' | 'bytedcli') => ({
  ok: true,
  value: {
    tool, unionId: 'on_alice', expiresAt: Date.now() + 3_600_000,
    variables: tool === 'lark-cli'
      ? { LARKSUITE_CLI_APP_ID: 'cli_platform', LARKSUITE_CLI_USER_ACCESS_TOKEN: 'platform-user-token' }
      : { BYTEDCLI_USER_CLOUD_JWT: 'cloud-jwt', BYTEDCLI_USER_CODE_JWT: 'code-jwt' },
  },
});
const platformGrantWithScopes = (scopes: string[]) => {
  const response = granted('lark-cli') as any;
  response.value.grantedScopes = scopes;
  return response;
};
const scopeSelector = { platformUrl: BINDING.platformUrl, appId: APP, openId: ALICE };
const REQUIRED_SCOPE = 'im:message.group_msg:get_as_user';

describe('policy off', () => {
  it('a bot without triggerUserAuth never consults the platform and publishes nothing', async () => {
    grantResponse = granted('lark-cli');
    const out = await publish(botConfig({ enabled: false }), ALICE);
    expect(out.every(o => o.state === 'off')).toBe(true);
    expect(grantCalls).toHaveLength(0);
    expect(existsSync(sessionIdentityPath(dir, SESSION, 'lark-cli'))).toBe(false);
    expect(existsSync(sessionIdentityPath(dir, SESSION, 'bytedcli'))).toBe(false);
  });
});

describe('credentialSource = local', () => {
  it('bytedcli in local mode mints from the per-person login on this machine', async () => {
    bytedcliJwts.set(ALICE, { cloudJwt: 'local-cloud', codeJwt: 'local-code' });
    const out = await publish(botConfig({ enabled: true, tools: ['bytedcli'], credentialSource: 'local' }), ALICE);
    expect(out.find(o => o.tool === 'bytedcli')?.state).toBe('user');
    expect(grantCalls).toHaveLength(0);
    expect(read('bytedcli')).toContain("BYTEDCLI_USER_CLOUD_JWT='local-cloud'");
  });

  it('never consults the platform even when bound', async () => {
    larkHomes.set(ALICE, '/homes/alice');
    const out = await publish(botConfig({ enabled: true, tools: ['lark-cli'], credentialSource: 'local' }), ALICE);
    expect(out.find(o => o.tool === 'lark-cli')?.state).toBe('user');
    expect(grantCalls).toHaveLength(0);
    expect(read('lark-cli')).toContain("BOTMUX_IDENTITY_MODE='user-home'");
  });
});

describe('credentialSource by capability on a bound host', () => {
  it('uses local Lark and platform ByteCloud in the same turn', async () => {
    larkHomes.set(ALICE, '/homes/alice');
    bytedcliJwts.set(ALICE, { cloudJwt: 'local-cloud' });
    grantResponse = granted('bytedcli');
    const out = await publish(botConfig({
      enabled: true, capabilities: ['lark-user', 'bytecloud'],
      credentialSource: { 'lark-user': 'local', bytecloud: 'platform' },
    }), ALICE);
    expect(out).toEqual([{ tool: 'lark-cli', state: 'user' }, { tool: 'bytedcli', state: 'user' }]);
    expect(grantCalls.map(req => req.tool)).toEqual(['bytedcli']);
    expect(read('lark-cli')).toContain("BOTMUX_IDENTITY_MODE='user-home'");
    expect(read('bytedcli')).toContain("BYTEDCLI_USER_CLOUD_JWT='cloud-jwt'");
  });

  it('uses local ByteCloud and refuses a missing platform Lark grant even with a local login', async () => {
    larkHomes.set(ALICE, '/homes/alice');
    bytedcliJwts.set(ALICE, { cloudJwt: 'local-cloud' });
    const out = await publish(botConfig({
      enabled: true, capabilities: ['lark-user', 'bytecloud'],
      credentialSource: { default: 'platform', bytecloud: 'local' },
    }), ALICE);
    expect(out).toEqual([{ tool: 'lark-cli', state: 'needs-authorization' }, { tool: 'bytedcli', state: 'user' }]);
    expect(grantCalls.map(req => req.tool)).toEqual(['lark-cli']);
    expect(resolveLarkCliHomeForTurn).not.toHaveBeenCalled();
    expect(beginLarkCliLogin).not.toHaveBeenCalled();
    expect(read('lark-cli')).toContain('[reason=platform_not_authorized]');
    expect(read('bytedcli')).toContain("BYTEDCLI_USER_CLOUD_JWT='local-cloud'");
  });
});

describe('credentialSource = auto, machine unbound', () => {
  beforeEach(() => { bound = false; });

  it('behaves exactly like local, including starting a local login on refusal', async () => {
    const out = await publish(botConfig({ enabled: true, tools: ['lark-cli'] }), ALICE);
    expect(out.find(o => o.tool === 'lark-cli')?.state).toBe('needs-authorization');
    expect(grantCalls).toHaveLength(0);
    expect(beginLarkCliLogin).toHaveBeenCalledTimes(1);
    expect(read('lark-cli')).toContain('https://example.test/local-lark-device');
  });
});

describe('credentialSource = auto, machine bound', () => {
  it('publishes a lark-cli grant as a user token identity stamped with the turn and sender', async () => {
    grantResponse = granted('lark-cli');
    const out = await publish(botConfig({ enabled: true, tools: ['lark-cli'] }), ALICE, 'om_42');
    expect(out.find(o => o.tool === 'lark-cli')?.state).toBe('user');
    const body = read('lark-cli');
    expect(body).toContain("BOTMUX_IDENTITY_MODE='user'");
    expect(body).toContain("LARKSUITE_CLI_APP_ID='cli_platform'");
    expect(body).toContain("LARKSUITE_CLI_USER_ACCESS_TOKEN='platform-user-token'");
    expect(body).toContain("BOTMUX_IDENTITY_TURN='om_42'");
    expect(body).toContain(`BOTMUX_IDENTITY_OPEN_ID='${ALICE}'`);
    // The daemon-resolved union id is what went to the platform — never the open_id.
    expect(grantCalls[0]).toMatchObject({ tool: 'lark-cli', unionId: 'on_alice', appId: APP, sessionId: SESSION, turnId: 'om_42' });
    expect(resolveLarkCliHomeForTurn).not.toHaveBeenCalled();
  });

  it('publishes a bytedcli grant with both JWTs', async () => {
    grantResponse = granted('bytedcli');
    const out = await publish(botConfig({ enabled: true, tools: ['bytedcli'] }), ALICE);
    expect(out.find(o => o.tool === 'bytedcli')?.state).toBe('user');
    const body = read('bytedcli');
    expect(body).toContain("BYTEDCLI_USER_CLOUD_JWT='cloud-jwt'");
    expect(body).toContain("BYTEDCLI_USER_CODE_JWT='code-jwt'");
  });

  it('ignores an existing local HOME: on a bound host the platform is the only source', async () => {
    larkHomes.set(ALICE, '/homes/alice');
    const out = await publish(botConfig({ enabled: true, tools: ['lark-cli'] }), ALICE);
    expect(out.find(o => o.tool === 'lark-cli')?.state).toBe('needs-authorization');
    expect(read('lark-cli')).not.toContain('/homes/alice');
    expect(resolveLarkCliHomeForTurn).not.toHaveBeenCalled();
    expect(beginLarkCliLogin).not.toHaveBeenCalled();
  });

  it('refuses without any link — and starts no local login — when neither side has credentials', async () => {
    const out = await publish(botConfig({ enabled: true, tools: ['lark-cli'] }), ALICE);
    expect(out.find(o => o.tool === 'lark-cli')?.state).toBe('needs-authorization');
    const body = read('lark-cli');
    expect(body).toContain("BOTMUX_IDENTITY_MODE='denied'");
    expect(body).not.toContain('https://');
    expect(body).toContain('中心化平台授权');
    expect(body).toContain('[reason=platform_not_authorized]');
    expect(body).not.toContain('local-lark-device');
    expect(beginLarkCliLogin).not.toHaveBeenCalled();
  });

  it('names the missing machine consent when the person authorized but has not allowed this machine', async () => {
    grantResponse = { ok: false, reason: 'consent_missing', error: 'consent_missing', authorizeUrl: 'https://platform.example.test/credentials' };
    await publish(botConfig({ enabled: true, tools: ['bytedcli'] }), ALICE);
    const body = read('bytedcli');
    expect(body).toContain('还没允许这台机器使用');
    expect(body).toContain('[reason=platform_consent_missing]');
    expect(body).not.toContain('https://');
    expect(beginBytedcliLogin).not.toHaveBeenCalled();
  });

  it('reports unavailable (not needs-authorization) when the platform is down and no local HOME exists', async () => {
    grantResponse = { ok: false, reason: 'network', error: 'ECONNREFUSED' };
    const out = await publish(botConfig({ enabled: true, tools: ['lark-cli'] }), ALICE);
    expect(out.find(o => o.tool === 'lark-cli')?.state).toBe('unavailable');
    expect(read('lark-cli')).toContain('中心化平台暂时不可达');
    expect(read('lark-cli')).toContain('[reason=platform_unreachable]');
    expect(beginLarkCliLogin).not.toHaveBeenCalled();
  });

  it('refuses when the platform is down even if a local HOME exists', async () => {
    grantResponse = { ok: false, reason: 'unavailable', status: 503, error: 'store_unavailable' };
    larkHomes.set(ALICE, '/homes/alice');
    const out = await publish(botConfig({ enabled: true, tools: ['lark-cli'] }), ALICE);
    expect(out.find(o => o.tool === 'lark-cli')?.state).toBe('unavailable');
    expect(read('lark-cli')).not.toContain('/homes/alice');
  });

  it('treats a not_teammate answer from an older platform as final, with no local login', async () => {
    grantResponse = { ok: false, reason: 'not_teammate', error: 'not_teammate' };
    const out = await publish(botConfig({ enabled: true, tools: ['lark-cli'] }), ALICE);
    expect(out.find(o => o.tool === 'lark-cli')?.state).toBe('needs-authorization');
    expect(read('lark-cli')).toContain('不在这台机器上为你签发');
    expect(read('lark-cli')).toContain('[reason=platform_not_teammate]');
    expect(beginLarkCliLogin).not.toHaveBeenCalled();
  });

  it('treats an unresolvable union id as unavailable, never as a different person', async () => {
    const SENDER = 'ou_unresolved_sender';
    unionIds.set(SENDER, null);
    const out = await publish(botConfig({ enabled: true, tools: ['lark-cli'] }), SENDER);
    expect(out.find(o => o.tool === 'lark-cli')?.state).toBe('unavailable');
    expect(read('lark-cli')).toContain('[reason=union_id_unresolved]');
    expect(grantCalls).toHaveLength(0);
    expect(beginLarkCliLogin).not.toHaveBeenCalled();
  });

  it('with an unresolvable union id, a local HOME is not consulted either', async () => {
    const SENDER = 'ou_unresolved_home';
    unionIds.set(SENDER, null);
    larkHomes.set(SENDER, '/homes/alice');
    const out = await publish(botConfig({ enabled: true, tools: ['lark-cli'] }), SENDER);
    expect(out.find(o => o.tool === 'lark-cli')?.state).toBe('unavailable');
    expect(read('lark-cli')).not.toContain('/homes/alice');
    expect(grantCalls).toHaveLength(0);
  });

  it('uses a local Bot token after a definite scope refusal only when its snapshot covers the request', async () => {
    rememberPlatformScopeFallback(scopeSelector, [REQUIRED_SCOPE], [REQUIRED_SCOPE]);
    vi.mocked(resolveLocalTokenWithScopes).mockResolvedValue({ accessToken: 'local-scoped-token', scopes: [REQUIRED_SCOPE] });
    grantResponse = platformGrantWithScopes([]);

    const out = await publish(botConfig({ enabled: true, tools: ['lark-cli'], credentialSource: 'auto' }), ALICE, 'om_local_scope');
    expect(out.find(o => o.tool === 'lark-cli')?.state).toBe('user');
    expect(read('lark-cli')).toContain("LARKSUITE_CLI_APP_ID='cli_bot'");
    expect(read('lark-cli')).toContain("LARKSUITE_CLI_USER_ACCESS_TOKEN='local-scoped-token'");
    expect(read('lark-cli')).not.toContain('platform-user-token');
    expect(resolveLarkCliHomeForTurn).not.toHaveBeenCalled();
  });

  it('also uses the covering local token when the platform still has no grant for the person', async () => {
    rememberPlatformScopeFallback(scopeSelector, [REQUIRED_SCOPE], [REQUIRED_SCOPE]);
    vi.mocked(resolveLocalTokenWithScopes).mockResolvedValue({ accessToken: 'local-scoped-token', scopes: [REQUIRED_SCOPE] });
    const out = await publish(botConfig({ enabled: true, tools: ['lark-cli'], credentialSource: 'auto' }), ALICE);
    expect(out.find(o => o.tool === 'lark-cli')?.state).toBe('user');
    expect(read('lark-cli')).toContain("LARKSUITE_CLI_USER_ACCESS_TOKEN='local-scoped-token'");
    expect(read('lark-cli')).not.toContain('[reason=platform_not_authorized]');
  });

  it('keeps the platform grant when the local token lacks any requested scope', async () => {
    rememberPlatformScopeFallback(scopeSelector, [REQUIRED_SCOPE, 'docx:document:readonly'], [REQUIRED_SCOPE]);
    vi.mocked(resolveLocalTokenWithScopes).mockResolvedValue({ accessToken: 'incomplete-local-token', scopes: [REQUIRED_SCOPE] });
    grantResponse = platformGrantWithScopes([]);
    await publish(botConfig({ enabled: true, tools: ['lark-cli'], credentialSource: 'auto' }), ALICE);
    expect(read('lark-cli')).toContain("LARKSUITE_CLI_USER_ACCESS_TOKEN='platform-user-token'");
    expect(read('lark-cli')).not.toContain('incomplete-local-token');
  });

  it('restores platform routing as soon as its grant covers the remembered request', async () => {
    rememberPlatformScopeFallback(scopeSelector, [REQUIRED_SCOPE], [REQUIRED_SCOPE]);
    vi.mocked(resolveLocalTokenWithScopes).mockResolvedValue({ accessToken: 'local-scoped-token', scopes: [REQUIRED_SCOPE] });
    grantResponse = platformGrantWithScopes([REQUIRED_SCOPE]);
    await publish(botConfig({ enabled: true, tools: ['lark-cli'], credentialSource: 'auto' }), ALICE);
    expect(read('lark-cli')).toContain("LARKSUITE_CLI_USER_ACCESS_TOKEN='platform-user-token'");
    expect(resolveLocalTokenWithScopes).not.toHaveBeenCalled();
    expect(activePlatformScopeFallback(scopeSelector)).toBeUndefined();
  });

  it('never applies a remembered scope fallback in explicit platform mode', async () => {
    rememberPlatformScopeFallback(scopeSelector, [REQUIRED_SCOPE], [REQUIRED_SCOPE]);
    vi.mocked(resolveLocalTokenWithScopes).mockResolvedValue({ accessToken: 'local-scoped-token', scopes: [REQUIRED_SCOPE] });
    grantResponse = platformGrantWithScopes([]);
    await publish(botConfig({ enabled: true, tools: ['lark-cli'], credentialSource: 'platform' }), ALICE);
    expect(read('lark-cli')).toContain("LARKSUITE_CLI_USER_ACCESS_TOKEN='platform-user-token'");
    expect(resolveLocalTokenWithScopes).not.toHaveBeenCalled();
  });

  it('expires the local preference and probes the platform again', async () => {
    const now = Date.now();
    rememberPlatformScopeFallback(scopeSelector, [REQUIRED_SCOPE], [REQUIRED_SCOPE], now);
    const active = activePlatformScopeFallback(scopeSelector, now)!;
    vi.useFakeTimers();
    vi.setSystemTime(active.expiresAt);
    vi.mocked(resolveLocalTokenWithScopes).mockResolvedValue({ accessToken: 'local-scoped-token', scopes: [REQUIRED_SCOPE] });
    grantResponse = platformGrantWithScopes([]);
    await publish(botConfig({ enabled: true, tools: ['lark-cli'], credentialSource: 'auto' }), ALICE);
    expect(read('lark-cli')).toContain("LARKSUITE_CLI_USER_ACCESS_TOKEN='platform-user-token'");
    expect(resolveLocalTokenWithScopes).not.toHaveBeenCalled();
  });

  it('retains an earlier usable local route when a different scope is rejected later', async () => {
    rememberPlatformScopeFallback(scopeSelector, [REQUIRED_SCOPE], [REQUIRED_SCOPE]);
    rememberPlatformScopeFallback(scopeSelector, ['docx:document:readonly'], ['docx:document:readonly']);
    vi.mocked(resolveLocalTokenWithScopes).mockResolvedValue({ accessToken: 'local-token-for-first-scope', scopes: [REQUIRED_SCOPE] });
    grantResponse = platformGrantWithScopes([]);
    await publish(botConfig({ enabled: true, tools: ['lark-cli'], credentialSource: 'auto' }), ALICE);
    expect(read('lark-cli')).toContain("LARKSUITE_CLI_USER_ACCESS_TOKEN='local-token-for-first-scope'");
    expect(read('lark-cli')).not.toContain('platform-user-token');
  });

  it('does not publish a fallback whose TTL expired while the token was resolving', async () => {
    const now = Date.now();
    vi.useFakeTimers();
    vi.setSystemTime(now);
    rememberPlatformScopeFallback(scopeSelector, [REQUIRED_SCOPE], [REQUIRED_SCOPE], now);
    const active = activePlatformScopeFallback(scopeSelector, now)!;
    let release!: (value: { accessToken: string; scopes: string[] }) => void;
    let markEntered!: () => void;
    const entered = new Promise<void>(resolve => { markEntered = resolve; });
    vi.mocked(resolveLocalTokenWithScopes).mockImplementation(() => {
      markEntered();
      return new Promise(resolve => { release = resolve; });
    });
    grantResponse = platformGrantWithScopes([]);
    const publication = publish(botConfig({ enabled: true, tools: ['lark-cli'], credentialSource: 'auto' }), ALICE);
    await entered;
    vi.setSystemTime(active.expiresAt);
    release({ accessToken: 'expired-local-fallback', scopes: [REQUIRED_SCOPE] });
    await publication;
    expect(read('lark-cli')).toContain("LARKSUITE_CLI_USER_ACCESS_TOKEN='platform-user-token'");
    expect(read('lark-cli')).not.toContain('expired-local-fallback');
  });

  it('drops a local fallback when live policy changes to explicit platform during token resolution', async () => {
    const config = botConfig({ enabled: true, tools: ['lark-cli'], credentialSource: 'auto' });
    let livePolicy = config.triggerUserAuth;
    rememberPlatformScopeFallback(scopeSelector, [REQUIRED_SCOPE], [REQUIRED_SCOPE]);
    let release!: (value: { accessToken: string; scopes: string[] }) => void;
    let markEntered!: () => void;
    const entered = new Promise<void>(resolve => { markEntered = resolve; });
    vi.mocked(resolveLocalTokenWithScopes).mockImplementation(() => {
      markEntered();
      return new Promise(resolve => { release = resolve; });
    });
    grantResponse = platformGrantWithScopes([]);
    const publication = publishTurnCliIdentity({
      botConfig: config, sessionDataDir: dir, sessionId: SESSION, senderOpenId: ALICE, turnId: 'om_policy_change',
      privateChat: true, currentPolicy: () => livePolicy,
    });
    await entered;
    livePolicy = parseTriggerUserAuthConfig({ enabled: true, tools: ['lark-cli'], credentialSource: 'platform' });
    release({ accessToken: 'local-token-after-policy-change', scopes: [REQUIRED_SCOPE] });
    const out = await publication;
    expect(out.find(o => o.tool === 'lark-cli')?.state).toBe('off');
    expect(existsSync(sessionIdentityPath(dir, SESSION, 'lark-cli'))).toBe(false);
  });

  it('retires a previously published local token when policy becomes explicit platform', async () => {
    const config = botConfig({ enabled: true, tools: ['lark-cli'], credentialSource: 'auto' });
    let livePolicy = config.triggerUserAuth;
    rememberPlatformScopeFallback(scopeSelector, [REQUIRED_SCOPE], [REQUIRED_SCOPE]);
    vi.mocked(resolveLocalTokenWithScopes).mockResolvedValue({ accessToken: 'old-local-token', scopes: [REQUIRED_SCOPE] });
    grantResponse = platformGrantWithScopes([]);
    await publish(config, ALICE, 'om_republish_policy');
    expect(read('lark-cli')).toContain('old-local-token');

    let release!: (value: { accessToken: string; scopes: string[] }) => void;
    let markEntered!: () => void;
    const entered = new Promise<void>(resolve => { markEntered = resolve; });
    vi.mocked(resolveLocalTokenWithScopes).mockImplementation(() => {
      markEntered();
      return new Promise(resolve => { release = resolve; });
    });
    const publication = publishTurnCliIdentity({
      botConfig: config, sessionDataDir: dir, sessionId: SESSION, senderOpenId: ALICE, turnId: 'om_republish_policy',
      privateChat: true, currentPolicy: () => livePolicy,
    });
    await entered;
    livePolicy = parseTriggerUserAuthConfig({ enabled: true, tools: ['lark-cli'], credentialSource: 'platform' });
    release({ accessToken: 'old-local-token', scopes: [REQUIRED_SCOPE] });
    const out = await publication;
    expect(out.find(o => o.tool === 'lark-cli')?.state).toBe('off');
    expect(existsSync(sessionIdentityPath(dir, SESSION, 'lark-cli'))).toBe(false);
  });

  it('does not delete a newer concurrent publication while retiring a superseded one', async () => {
    const config = botConfig({ enabled: true, tools: ['lark-cli'], credentialSource: 'auto' });
    let livePolicy = config.triggerUserAuth;
    rememberPlatformScopeFallback(scopeSelector, [REQUIRED_SCOPE], [REQUIRED_SCOPE]);
    vi.mocked(resolveLocalTokenWithScopes).mockResolvedValue({ accessToken: 'old-local-token', scopes: [REQUIRED_SCOPE] });
    grantResponse = platformGrantWithScopes([]);
    await publish(config, ALICE, 'om_republish_concurrent');

    let release!: (value: { accessToken: string; scopes: string[] }) => void;
    let markEntered!: () => void;
    const entered = new Promise<void>(resolve => { markEntered = resolve; });
    vi.mocked(resolveLocalTokenWithScopes).mockImplementation(() => {
      markEntered();
      return new Promise(resolve => { release = resolve; });
    });
    const publication = publishTurnCliIdentity({
      botConfig: config, sessionDataDir: dir, sessionId: SESSION, senderOpenId: ALICE, turnId: 'om_republish_concurrent',
      privateChat: true, currentPolicy: () => livePolicy,
    });
    await entered;
    livePolicy = parseTriggerUserAuthConfig({ enabled: true, tools: ['lark-cli'], credentialSource: 'platform' });
    writeSessionIdentity(dir, SESSION, {
      tool: 'lark-cli', appId: 'cli_platform', userAccessToken: 'newer-platform-token',
      turnId: 'om_republish_concurrent', openId: ALICE,
    }, 'single');
    release({ accessToken: 'old-local-token', scopes: [REQUIRED_SCOPE] });
    await publication;
    expect(read('lark-cli')).toContain('newer-platform-token');
  });

  it('withholds for a turn with no human sender without asking the platform', async () => {
    grantResponse = granted('lark-cli');
    const out = await publish(botConfig({ enabled: true, tools: ['lark-cli'] }), undefined);
    expect(out.find(o => o.tool === 'lark-cli')?.state).toBe('needs-authorization');
    expect(grantCalls).toHaveLength(0);
  });
});

describe('union id learned from the inbound event', () => {
  // The contact API answers only for people inside the bot app's contact range
  // (41050 otherwise); every message event carries the sender's union_id anyway.
  const inbound = (openId: string, unionId: string, senderType = 'user') =>
    ({ sender: { sender_type: senderType, sender_id: { open_id: openId, union_id: unionId } } });
  let contactLookups: string[];
  beforeEach(() => {
    contactLookups = [];
    __setPlatformCredentialDepsForTest({
      readBinding: () => (bound ? BINDING : null),
      resolveUnionId: async (_app, openId) => { contactLookups.push(openId); return null; },
      requestGrant: async (req) => { grantCalls.push(req); return typeof grantResponse === 'function' ? grantResponse(req) : grantResponse; },
    });
  });

  it('a sender outside the contact range still gets their platform grant', async () => {
    grantResponse = granted('lark-cli');
    noteInboundSenderUnionId(APP, inbound(ALICE, 'on_alice'));
    const out = await publish(botConfig({ enabled: true, tools: ['lark-cli'] }), ALICE);
    expect(out.find(o => o.tool === 'lark-cli')?.state).toBe('user');
    expect(grantCalls[0]).toMatchObject({ tool: 'lark-cli', unionId: 'on_alice' });
    expect(contactLookups).toHaveLength(0);
  });

  it('without an event the contact lookup is still the fallback, and its failure stays unavailable', async () => {
    const SENDER = 'ou_never_messaged';
    const out = await publish(botConfig({ enabled: true, tools: ['lark-cli'] }), SENDER);
    expect(out.find(o => o.tool === 'lark-cli')?.state).toBe('unavailable');
    expect(contactLookups).toEqual([SENDER]);
    expect(grantCalls).toHaveLength(0);
  });

  it('ignores bot senders and malformed ids', async () => {
    const SENDER = 'ou_malformed_events';
    noteInboundSenderUnionId(APP, inbound(SENDER, 'on_alice', 'app'));
    noteInboundSenderUnionId(APP, inbound(SENDER, '../on_alice'));
    noteInboundSenderUnionId(APP, inbound('not-an-open-id', 'on_alice'));
    noteInboundSenderUnionId(APP, inbound(SENDER, SENDER)); // an open_id is never a union_id
    noteSenderUnionId(APP, SENDER, 'ou_someone');
    noteInboundSenderUnionId(APP, null);
    noteInboundSenderUnionId(APP, { sender: { sender_type: 'user' } });
    const out = await publish(botConfig({ enabled: true, tools: ['lark-cli'] }), SENDER);
    expect(out.find(o => o.tool === 'lark-cli')?.state).toBe('unavailable');
    expect(grantCalls).toHaveLength(0);
  });

  it('is scoped to the app that received the event (open_id is app-scoped)', async () => {
    const SENDER = 'ou_other_app_sender';
    noteInboundSenderUnionId('cli_other_bot', inbound(SENDER, 'on_someone_else'));
    const out = await publish(botConfig({ enabled: true, tools: ['lark-cli'] }), SENDER);
    expect(out.find(o => o.tool === 'lark-cli')?.state).toBe('unavailable');
    expect(grantCalls).toHaveLength(0);
  });

  it('a pair from a trusted host record (scheduled run) seeds the same way', async () => {
    grantResponse = granted('bytedcli');
    noteSenderUnionId(APP, ALICE, 'on_alice');
    const out = await publish(botConfig({ enabled: true, tools: ['bytedcli'] }), ALICE);
    expect(out.find(o => o.tool === 'bytedcli')?.state).toBe('user');
    expect(grantCalls[0]).toMatchObject({ tool: 'bytedcli', unionId: 'on_alice' });
    expect(contactLookups).toHaveLength(0);
  });
});

describe('credentialSource = platform', () => {
  it('refuses when unbound and never looks at local state', async () => {
    bound = false;
    larkHomes.set(ALICE, '/homes/alice');
    const out = await publish(botConfig({ enabled: true, tools: ['lark-cli'], credentialSource: 'platform' }), ALICE);
    expect(out.find(o => o.tool === 'lark-cli')?.state).toBe('needs-authorization');
    expect(read('lark-cli')).toContain('尚未绑定中心化平台');
    expect(resolveLarkCliHomeForTurn).not.toHaveBeenCalled();
    expect(beginLarkCliLogin).not.toHaveBeenCalled();
  });

  it('ignores a local HOME when the platform has no credential', async () => {
    larkHomes.set(ALICE, '/homes/alice');
    const out = await publish(botConfig({ enabled: true, tools: ['lark-cli'], credentialSource: 'platform' }), ALICE);
    expect(out.find(o => o.tool === 'lark-cli')?.state).toBe('needs-authorization');
    expect(read('lark-cli')).toContain("BOTMUX_IDENTITY_MODE='denied'");
    expect(resolveLarkCliHomeForTurn).not.toHaveBeenCalled();
  });

  it('uses the grant when the platform has one', async () => {
    grantResponse = granted('bytedcli');
    const out = await publish(botConfig({ enabled: true, tools: ['bytedcli'], credentialSource: 'platform' }), ALICE);
    expect(out.find(o => o.tool === 'bytedcli')?.state).toBe('user');
  });

  it.each([
    ['network', { ok: false, reason: 'network', error: 'ECONNRESET' }],
    ['5xx', { ok: false, reason: 'unavailable', status: 503, error: 'store_unavailable' }],
    ['not deployed', { ok: false, reason: 'not_deployed' }],
  ])('platform unreachable (%s): reports unavailable, ignores a local HOME and starts no local login', async (_label, resp) => {
    grantResponse = resp;
    larkHomes.set(ALICE, '/homes/alice');
    const out = await publish(botConfig({ enabled: true, tools: ['lark-cli'], credentialSource: 'platform' }), ALICE);
    expect(out.find(o => o.tool === 'lark-cli')?.state).toBe('unavailable');
    expect(read('lark-cli')).toContain('中心化平台暂时不可达');
    expect(resolveLarkCliHomeForTurn).not.toHaveBeenCalled();
    expect(beginLarkCliLogin).not.toHaveBeenCalled();
  });
});

describe('delegated identity (signed cross-bot dispatch)', () => {
  // credentialOpenId is the requester as seen by the ISSUING app (the key of
  // their local stores here); targetOpenId is the same human in the receiving
  // app. Neither is a platform key: the platform is asked with the union_id the
  // daemon verified in the signed dispatch record, so the three stay distinct.
  const delegated = (tools: Array<'lark-cli' | 'bytedcli'>) => ({
    credentialOpenId: 'ou_requester', targetOpenId: 'ou_requester_in_target_app',
    unionId: 'on_requester', tools, dispatchRoot: 'om_root',
  });
  const publishDelegated = (tools: Array<'lark-cli' | 'bytedcli'>, triggerUserAuth: unknown) => publishTurnCliIdentity({
    botConfig: botConfig(triggerUserAuth), sessionDataDir: dir, sessionId: SESSION,
    senderOpenId: undefined, delegatedIdentity: delegated(tools), turnId: 'om_d',
  });
  const contactLookups: string[] = [];
  beforeEach(() => {
    contactLookups.length = 0;
    // An app-scoped open_id resolves only inside the app that issued it, and
    // a receiving bot's contact range usually does not cover the requester.
    unionIds = new Map([['ou_requester', 'on_issuer_scope_only'], ['ou_requester_in_target_app', null]]);
    __setPlatformCredentialDepsForTest({
      readBinding: () => (bound ? BINDING : null),
      resolveUnionId: async (_app, openId) => { contactLookups.push(openId); return unionIds.get(openId) ?? null; },
      requestGrant: async (req) => { grantCalls.push(req); return typeof grantResponse === 'function' ? grantResponse(req) : grantResponse; },
    });
  });

  it.each(['lark-cli', 'bytedcli'] as const)('asks the platform for %s with the union_id from the dispatch, never an open_id lookup', async tool => {
    grantResponse = (req: any) => (req.unionId === 'on_requester' ? granted(tool) : { ok: false, reason: 'not_authorized', error: 'x' });
    const out = await publishDelegated([tool], { enabled: true, tools: [tool], credentialSource: 'platform' });
    expect(out.find(o => o.tool === tool)?.state).toBe('user');
    expect(grantCalls.map(call => call.unionId)).toEqual(['on_requester']);
    expect(contactLookups).toEqual([]);
    expect(read(tool)).toContain(tool === 'bytedcli' ? 'cloud-jwt' : 'platform-user-token');
  });

  it('still gets the platform grant while the contact API is unavailable', async () => {
    __setPlatformCredentialDepsForTest({
      readBinding: () => BINDING,
      resolveUnionId: async () => { throw new Error('contact API unavailable'); },
      requestGrant: async (req) => { grantCalls.push(req); return granted('bytedcli'); },
    });
    const out = await publishDelegated(['bytedcli'], { enabled: true, tools: ['bytedcli'] });
    expect(out.find(o => o.tool === 'bytedcli')?.state).toBe('user');
    expect(grantCalls[0].unionId).toBe('on_requester');
  });

  it('in platform mode a non-grant denies the delegated turn without any local lookup', async () => {
    larkHomes.set('ou_requester', '/homes/requester');
    bytedcliJwts.set('ou_requester', { cloudJwt: 'local-requester' });
    const out = await publishDelegated(['lark-cli', 'bytedcli'], { enabled: true, tools: ['lark-cli', 'bytedcli'], credentialSource: 'platform' });
    expect(out.map(o => o.state)).toEqual(['needs-authorization', 'needs-authorization']);
    expect(resolveLarkCliHomeForTurn).not.toHaveBeenCalled();
    expect(read('bytedcli')).not.toContain('local-requester');
    expect(read('bytedcli')).toContain("BOTMUX_IDENTITY_MODE='denied'");
  });

  it('in auto mode on a bound host a non-grant is denied even when the requester has a local login', async () => {
    bytedcliJwts.set('ou_requester', { cloudJwt: 'local-requester' });
    const out = await publishDelegated(['bytedcli'], { enabled: true, tools: ['bytedcli'] });
    expect(out.find(o => o.tool === 'bytedcli')?.state).toBe('needs-authorization');
    expect(read('bytedcli')).not.toContain('local-requester');
  });

  it('in auto mode on an unbound host the delegated turn uses the requester\'s local login', async () => {
    bound = false;
    bytedcliJwts.set('ou_requester', { cloudJwt: 'local-requester' });
    const out = await publishDelegated(['bytedcli'], { enabled: true, tools: ['bytedcli'] });
    expect(out.find(o => o.tool === 'bytedcli')?.state).toBe('user');
    expect(read('bytedcli')).toContain('local-requester');
  });

  it('in auto mode with neither a grant nor a local login the delegated turn is denied explicitly', async () => {
    const out = await publishDelegated(['bytedcli'], { enabled: true, tools: ['bytedcli'] });
    expect(out.find(o => o.tool === 'bytedcli')?.state).toBe('needs-authorization');
    expect(read('bytedcli')).toContain("BOTMUX_IDENTITY_MODE='denied'");
    expect(read('bytedcli')).toContain('delegated bytedcli execution refused');
  });

  it('a malformed dispatch union_id is never sent to the platform', async () => {
    const out = await publishTurnCliIdentity({
      botConfig: botConfig({ enabled: true, tools: ['bytedcli'], credentialSource: 'platform' }), sessionDataDir: dir, sessionId: SESSION,
      senderOpenId: undefined, delegatedIdentity: { ...delegated(['bytedcli']), unionId: 'ou_requester' }, turnId: 'om_d',
    });
    expect(out.find(o => o.tool === 'bytedcli')?.state).toBe('needs-authorization');
    expect(grantCalls).toEqual([]);
  });
});


describe('both tools from the platform', () => {
  it('asks for both grants at once, with one union_id lookup for the sender', async () => {
    const SENDER = 'ou_both_tools';
    const lookups: string[] = [];
    const pending: Array<() => void> = [];
    __setPlatformCredentialDepsForTest({
      readBinding: () => BINDING,
      resolveUnionId: async (_app, openId) => { lookups.push(openId); await new Promise(r => setTimeout(r, 5)); return 'on_both_tools'; },
      requestGrant: (req) => new Promise(resolve => {
        grantCalls.push(req);
        pending.push(() => resolve(granted(req.tool) as any));
      }),
    });
    const run = publish(botConfig({ enabled: true, tools: ['lark-cli', 'bytedcli'], credentialSource: 'platform' }), SENDER);
    await vi.waitFor(() => expect(grantCalls.map(c => c.tool).sort()).toEqual(['bytedcli', 'lark-cli']));
    pending.forEach(release => release());
    expect((await run).map(o => o.state)).toEqual(['user', 'user']);
    expect(lookups).toEqual([SENDER]);
    expect(read('lark-cli')).toContain('platform-user-token');
    expect(read('bytedcli')).toContain('cloud-jwt');
  });
});

describe('union_id lookup sharing', () => {
  it('a hung contact lookup holds only the turns that joined it, not later ones', async () => {
    const SENDER = 'ou_hung_lookup';
    vi.useFakeTimers();
    try {
      const calls: string[] = [];
      __setPlatformCredentialDepsForTest({
        readBinding: () => BINDING,
        resolveUnionId: (_app, openId) => { calls.push(openId); return calls.length === 1 ? new Promise(() => {}) : Promise.resolve('on_hung_lookup'); },
        requestGrant: async (req) => { grantCalls.push(req); return granted(req.tool) as any; },
      });
      const config = botConfig({ enabled: true, tools: ['lark-cli'], credentialSource: 'platform' });
      void publishTurnCliIdentity({ botConfig: config, sessionDataDir: dir, sessionId: 'sess-hung', senderOpenId: SENDER, turnId: 'om_hung', privateChat: true });
      await vi.advanceTimersByTimeAsync(UNION_ID_SHARE_MS + 1);
      const later = publishTurnCliIdentity({ botConfig: config, sessionDataDir: dir, sessionId: SESSION, senderOpenId: SENDER, turnId: 'om_later', privateChat: true });
      await vi.advanceTimersByTimeAsync(1);
      expect((await later).find(o => o.tool === 'lark-cli')?.state).toBe('user');
      expect(calls).toEqual([SENDER, SENDER]);
    } finally { vi.useRealTimers(); }
  });

  it('a lookup started before the deps were swapped does not seed the new cache', async () => {
    const SENDER = 'ou_deps_swapped';
    let release!: (v: string) => void;
    __setPlatformCredentialDepsForTest({
      readBinding: () => BINDING,
      resolveUnionId: () => new Promise(r => { release = r; }),
      requestGrant: async (req) => { grantCalls.push(req); return granted(req.tool) as any; },
    });
    const config = botConfig({ enabled: true, tools: ['lark-cli'], credentialSource: 'platform' });
    const stale = publish(config, SENDER, 'om_stale');
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    const fresh: string[] = [];
    __setPlatformCredentialDepsForTest({
      readBinding: () => BINDING,
      resolveUnionId: async (_app, openId) => { fresh.push(openId); return null; },
      requestGrant: async (req) => { grantCalls.push(req); return granted(req.tool) as any; },
    });
    release('on_stale');
    await stale;
    const out = await publish(config, SENDER, 'om_fresh');
    expect(fresh).toEqual([SENDER]);
    expect(out.find(o => o.tool === 'lark-cli')?.state).toBe('unavailable');
  });
});


describe('machine authorization revocation during publication', () => {
  it.each(['proven', undefined] as const)('does not publish an in-flight credential after its person epoch changes (%s)', async storageModel => {
    const { recordPerson } = await import('../src/services/person-directory.js');
    const { bumpCliAuthEpoch } = await import('../src/services/cli-auth-epoch.js');
    const { recallProvenIdentityContent } = await import('../src/core/cli-identity.js');
    const sender = 'ou_machine_revoke_overlap', union = 'on_machine_revoke_overlap';
    unionIds.set(sender, union);
    recordPerson(APP, sender, union);
    grantResponse = async () => { bumpCliAuthEpoch(union); return granted('bytedcli'); };
    const outcomes = await publishTurnCliIdentity({
      botConfig: botConfig({ enabled: true, tools: ['bytedcli'], credentialSource: 'platform' }),
      sessionDataDir: dir, sessionId: SESSION, senderOpenId: sender, turnId: 'revoke-overlap', storageModel,
    });
    expect(outcomes.every(outcome => outcome.state === 'off')).toBe(true);
    expect(recallProvenIdentityContent(dir, SESSION, 'revoke-overlap', 'bytedcli')).toBeUndefined();
    expect(existsSync(sessionIdentityPath(dir, SESSION, 'bytedcli'))).toBe(false);
  });
});
