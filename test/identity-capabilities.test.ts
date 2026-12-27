/**
 * Per-capability publication: which identities the daemon publishes for a turn
 * under each capability switch table.
 *
 * Run:  npx vitest run --project unit test/identity-capabilities.test.ts
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { t } from '../src/i18n/index.js';
import { AuthLinkWriteCancelledError } from '../src/core/auth-link-delivery.js';
import { logger } from '../src/utils/logger.js';
import { LarkApiError } from '../src/im/lark/lark-errors.js';

vi.mock('../src/utils/user-token.js', () => ({
  resolveUserToken: vi.fn(async () => null),
  resolveUserTokenWithScopes: vi.fn(async () => null),
  generateAuthUrl: vi.fn(() => ({ authUrl: 'https://local-bot.example.test/authorize', state: 'local-state',
    expiresAt: Date.now() + 5 * 60_000 })),
  trackAuthorizationCodeRequest: vi.fn((input: any) => ({
    authUrl: input.authUrl,
    expiresIn: Math.max(1, Math.ceil((input.expiresAt - Date.now()) / 1_000)),
    scopes: ['offline_access', 'im:chat:read'],
    flow: 'authorization_code' as const,
    state: input.state,
    poll: vi.fn(async () => ({ status: 'pending' as const })),
  })),
  userTokenAuthState: vi.fn((): { state: string } => ({ state: 'needs-login' })),
  lookupAuthorizedUserName: vi.fn(() => undefined),
  isUsableOpenId: (openId: unknown) => typeof openId === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(openId),
}));
vi.mock('../src/core/user-authorization-card.js', () => ({
  deliverUserAuthorizationCard: vi.fn(),
}));
let renewed: { cloudJwt: string; codeJwt?: string } | null = null;
const bytedcliJwts = new Map<string, { cloudJwt: string; codeJwt?: string }>();
vi.mock('../src/services/bytedcli-auth.js', () => ({
  renewBytedcliJwts: vi.fn(async () => renewed),
  mintBytedcliJwts: vi.fn(async (openId: string) => bytedcliJwts.get(openId) ?? null),
  beginBytedcliLogin: vi.fn(async () => ({ authUrl: 'https://cloud.example.test/auth', completeToken: 'tok' })),
  describeBytedcliAuth: vi.fn(async (openId: string) => ({ state: bytedcliJwts.has(openId) ? 'authorized' : 'needs-login' })),
}));
const meegoLoggedIn = new Set<string>();
// Explicit event bus for the mocked module: vi.mock's importOriginal spread does not preserve
// the real module's listener-set closure, so the cap-side subscription wiring needs its own bus.
const meegoCompletionBus = vi.hoisted(() => {
  const listeners = new Set<(openId: string, tenant?: 'dcar') => void>();
  return {
    listeners,
    emit: (openId: string, tenant?: 'dcar') => { for (const listener of [...listeners]) listener(openId, tenant); },
  };
});
const meegoGoneBus = vi.hoisted(() => {
  const listeners = new Set<(openId: string, tenant?: 'dcar') => void>();
  return {
    listeners,
    emit: (openId: string, tenant?: 'dcar') => { for (const listener of [...listeners]) listener(openId, tenant); },
  };
});
vi.mock('../src/services/meego-auth.js', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requestMeegoLogin: vi.fn(async (openId: string) => meegoLoggedIn.has(openId)
    ? { state: 'ready' } : { state: 'link', authUrl: 'https://meego.example.test/device' }),
  confirmMeegoLoginLinkDelivery: vi.fn(),
  meegoLoginLinkStillCurrent: vi.fn(() => true),
  meegoLoginUrlStillCurrent: vi.fn(() => true),
  onMeegoLoginCompleted: (listener: (openId: string, tenant?: 'dcar') => void) => {
    meegoCompletionBus.listeners.add(listener);
    return () => { meegoCompletionBus.listeners.delete(listener); };
  },
  onMeegoChallengeGone: (listener: (openId: string, tenant?: 'dcar') => void) => {
    meegoGoneBus.listeners.add(listener);
    return () => { meegoGoneBus.listeners.delete(listener); };
  },
}));
vi.mock('../src/services/lark-cli-auth.js', () => ({
  resolveLarkCliHomeForTurn: vi.fn(async () => null),
  pendingLarkCliChallenge: vi.fn(() => null),
  beginLarkCliLogin: vi.fn(async () => ({ authUrl: 'https://lark.example.test/device', completeToken: 'lt' })),
  describeLarkCliAuth: vi.fn(() => ({ state: 'needs-login' })),
}));

const { publishTurnCliIdentity } = await import('../src/core/turn-cli-identity.js');
const { recallProvenIdentityContent, forgetProvenIdentityContent } = await import('../src/core/cli-identity.js');
const { parseTriggerUserAuthConfig } = await import('../src/services/trigger-user-auth.js');
const { beginBytedcliLogin } = await import('../src/services/bytedcli-auth.js');
const { beginLarkCliLogin } = await import('../src/services/lark-cli-auth.js');
const {requestMeegoLogin, confirmMeegoLoginLinkDelivery, meegoLoginLinkStillCurrent, meegoLoginUrlStillCurrent} = await import('../src/services/meego-auth.js');
const { requestUnattendedAuthorization, noticeUnattendedLapse, deliverUnattendedLapse, missingAuthorizationEntries, clearRestoredLapses, offerAuthorizationAtCreation, clearAuthorizationNoticesForUser, __resetUnattendedNoticesForTest } = await import('../src/core/capability-authorization.js');
const { __setPlatformCredentialDepsForTest } = await import('../src/core/platform-credential-source.js');
const { __resetPlatformAuthorizationRequestForTest } = await import('../src/core/platform-authorization-request.js');
const { __resetPlatformScopeFallbackForTest } = await import('../src/core/lark-scope-fallback.js');
const { generateAuthUrl: generateBotAuthUrl, trackAuthorizationCodeRequest: trackBotAuthUrl } = await import('../src/utils/user-token.js');
const { deliverUserAuthorizationCard: deliverBotOAuthCard } = await import('../src/core/user-authorization-card.js');
const credentialRequestClient = await import('../src/platform/credential-request-client.js');
const { renewExpiringBytedcliIdentities, forgetBytedcliIdentityRenewals } = await import('../src/core/bytedcli-identity-renewal.js');

const SESSION = 'sess-cap';
const TURN = 'om_t1';
const ALICE = 'ou_alice';
let dir: string;

beforeEach(async () => {
  renewed = null;
  __resetUnattendedNoticesForTest();
  __resetPlatformAuthorizationRequestForTest();
  __resetPlatformScopeFallbackForTest();
  vi.mocked(generateBotAuthUrl).mockClear();
  vi.mocked(trackBotAuthUrl).mockClear();
  vi.mocked(deliverBotOAuthCard).mockReset().mockResolvedValue({ delivery: 'dm_failed' });
  (await import('../src/services/person-directory.js')).__resetPersonDirectoryForTest();
  vi.mocked(beginBytedcliLogin).mockClear();
  vi.mocked(requestMeegoLogin).mockClear();
  vi.mocked(confirmMeegoLoginLinkDelivery).mockClear();
  vi.mocked(meegoLoginLinkStillCurrent).mockReset().mockReturnValue(true);
  vi.mocked(meegoLoginUrlStillCurrent).mockReset().mockReturnValue(true);
  meegoLoggedIn.clear();
  bytedcliJwts.clear();
  bytedcliJwts.set(ALICE, { cloudJwt: 'cloud-jwt', codeJwt: 'code-jwt' });
  dir = mkdtempSync(join(tmpdir(), 'botmux-capabilities-'));
});
afterEach(() => {
  forgetProvenIdentityContent(dir, SESSION);
  rmSync(dir, { recursive: true, force: true });
});

const publish = (triggerUserAuth: unknown, senderOpenId: string | null = ALICE, delegatedIdentity?: object) => publishTurnCliIdentity({
  botConfig: {
    larkAppId: 'cli_bot', larkAppSecret: 'secret', brand: 'feishu',
    triggerUserAuth: parseTriggerUserAuthConfig({ credentialSource: 'local', ...(triggerUserAuth as object) }) ?? undefined,
  } as any,
  sessionDataDir: dir, sessionId: SESSION, senderOpenId: senderOpenId ?? undefined, turnId: TURN, ...(delegatedIdentity ? { delegatedIdentity: delegatedIdentity as any } : {}), storageModel: 'proven', privateChat: false,
});
const body = (tool: 'bytedcli' | 'codebase' | 'bitscli' | 'lark-cli') =>
  recallProvenIdentityContent(dir, SESSION, TURN, tool);

describe('Meego authorization stays on demand', () => {
  const send = vi.fn(async (_to: string, _text: string, _guard?: () => boolean) => undefined);
  const bot = (caps = ['bytecloud', 'meego'], source = 'local', execution = 'trigger-user') => ({
    larkAppId: 'cli_bot', larkToolBinding: true,
    triggerUserAuth: parseTriggerUserAuthConfig({
      enabled: true, capabilities: caps, credentialSource: source, bytecloudExecution: execution,
    }),
  } as any);
  beforeEach(() => {
    send.mockReset(); send.mockResolvedValue(undefined);
    __setPlatformCredentialDepsForTest(null);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-29T04:40:25Z'));
  });
  afterEach(() => { __setPlatformCredentialDepsForTest(null); vi.useRealTimers(); });

  it.each([
    [['meego'], 'local', 'trigger-user'],
    [['bytecloud', 'meego'], 'local', 'trigger-user'],
    [['bytecloud', 'meego'], 'auto', 'read-machine-write-actor'],
  ])('schedule creation never starts Meego login with %j, %s, %s', async (caps, source, execution) => {
    const args = { botConfig: bot(caps as string[], source as string, execution as string), openId: ALICE, locale: 'zh' as const, sendDirect: send };
    for (const elapsed of [0, 60 * 60_000, 24 * 60 * 60_000]) {
      vi.setSystemTime(Date.now() + elapsed);
      await offerAuthorizationAtCreation(args);
    }
    expect(requestMeegoLogin).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('companion authorization entries never start Meego login for another provider', async () => {
    bytedcliJwts.clear();
    const cfg = bot();
    expect(await missingAuthorizationEntries(cfg, ALICE, { except: 'bytedcli' })).toEqual([]);
    const entries = await missingAuthorizationEntries(cfg, ALICE, { known: { provider: 'bytedcli' } });
    expect(entries).toEqual([{ provider: 'bytedcli', url: 'https://cloud.example.test/auth' }]);
    expect(requestMeegoLogin).not.toHaveBeenCalled();
  });

  it('a Lark refusal does not request Meego; a later Meego refusal still delivers its own link', async () => {
    const shared = { appId: 'cli_bot', taskId: 'alerts', taskName: 'alerts', openId: ALICE, locale: 'zh' as const,
      botConfig: bot(['lark-user', 'meego']), sendDirect: send };
    await noticeUnattendedLapse({ ...shared, provider: 'lark-cli', url: 'https://lark.example.test/device' });
    expect(requestMeegoLogin).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]).toEqual([ALICE, expect.stringContaining('https://lark.example.test/device')]);
    expect(send.mock.calls[0][1]).not.toContain('https://meego.example.test/device');

    expect(await requestUnattendedAuthorization({ ...shared, provider: 'meego' })).toBe('delivered');
    expect(send).toHaveBeenCalledTimes(2);
    const [meegoTo, meegoText, meegoGuard] = send.mock.calls[1];
    expect(meegoTo).toBe(ALICE);
    expect(meegoText).toContain('https://meego.example.test/device');
    expect(meegoGuard).toEqual(expect.any(Function));
  });

  it('reports a terminal Meego save failure privately without another link and dedups it', async () => {
    vi.mocked(requestMeegoLogin)
      .mockResolvedValueOnce({ state: 'not_saved' })
      .mockResolvedValueOnce({ state: 'not_saved' });
    const shared = { appId: 'cli_bot', taskId: 'alerts', taskName: 'alerts', openId: ALICE, locale: 'zh' as const,
      botConfig: bot(['meego']), sendDirect: send };
    expect(await requestUnattendedAuthorization({ ...shared, provider: 'meego' })).toBe('delivered');
    expect(await requestUnattendedAuthorization({ ...shared, provider: 'meego' })).toBe('delivered');
    expect(send).toHaveBeenCalledTimes(1);
    const [to, text] = send.mock.calls[0];
    expect(to).toBe(ALICE);
    expect(text).toContain('没有把登录存上');
    expect(text).toContain('/login meego');
    expect(text).not.toContain('https://');
  });

  it('rechecks a Meego link immediately before an unattended private write', async () => {
    let current = true;
    vi.mocked(meegoLoginLinkStillCurrent).mockImplementation(() => current);
    vi.mocked(requestMeegoLogin).mockResolvedValueOnce({
      state: 'link', authUrl: 'https://meego.example/device?code=queued', deliveryId: 'proof-queued',
    });
    const writes: string[] = [];
    send.mockImplementation(async (_to, text, guard) => {
      if (guard) {
        current = false;
        if (!guard()) throw new Error('cancelled before write');
      }
      writes.push(text);
    });
    const outcome = await requestUnattendedAuthorization({
      appId: 'cli_bot', taskId: 'alerts', taskName: 'alerts', openId: ALICE, locale: 'zh',
      botConfig: bot(['meego']), provider: 'meego', sendDirect: send,
    });
    expect(outcome).toBe('delivered');
    expect(writes).toHaveLength(1);
    expect(writes[0]).toContain('没有把登录存上');
    expect(writes[0]).not.toContain('code=queued');
    expect(confirmMeegoLoginLinkDelivery).not.toHaveBeenCalled();
  });
});

describe('capability switch table decides what is published', () => {
  it('bytecloud on, meego off: ByteCloud identity with companions, no Meego store', async () => {
    const outcomes = await publish({ enabled: true, capabilities: ['bytecloud'] });
    expect(outcomes).toEqual([{ tool: 'lark-cli', state: 'off' }, { tool: 'bytedcli', state: 'user' }]);
    expect(body('bytedcli')).toContain("BYTEDCLI_USER_CLOUD_JWT='cloud-jwt'");
    expect(body('bytedcli')).not.toContain('BOTMUX_MEEGO_HOME');
    expect(body('codebase')).toContain("CODEBASE_CLI_USER_JWT='code-jwt'");
    expect(body('bitscli')).toContain("AIME_USER_CLOUD_JWT='cloud-jwt'");
    expect(body('bitscli')).toContain(`BOTMUX_IDENTITY_OPEN_ID='${ALICE}'`);
  });

  it('bytecloud and meego on: the person\'s Meego store is published too', async () => {
    await publish({ enabled: true, capabilities: ['bytecloud', 'meego'] });
    expect(body('bytedcli')).toContain("BYTEDCLI_USER_CLOUD_JWT='cloud-jwt'");
    expect(body('bytedcli')).toContain('BOTMUX_MEEGO_HOME=');
  });

  it('tools-only config behaves as bytecloud + meego', async () => {
    await publish({ enabled: true, tools: ['bytedcli'] });
    expect(body('bytedcli')).toContain('BOTMUX_MEEGO_HOME=');
    expect(body('bitscli')).toContain('AIME_USER_CLOUD_JWT');
  });

  it('meego on, bytecloud off: Meego-only identity, no ByteCloud JWT and no companions', async () => {
    const outcomes = await publish({ enabled: true, capabilities: ['meego'] });
    expect(outcomes).toEqual([{ tool: 'lark-cli', state: 'off' }, { tool: 'bytedcli', state: 'user' }]);
    expect(body('bytedcli')).toContain('BOTMUX_MEEGO_HOME=');
    expect(body('bytedcli')).not.toContain('CLOUD_JWT');
    expect(body('codebase')).toBeUndefined();
    expect(body('bitscli')).toBeUndefined();
  });

  it('lark-user only: bytedcli is native, nothing published for it', async () => {
    const outcomes = await publish({ enabled: true, capabilities: ['lark-user'] });
    expect(outcomes.find(o => o.tool === 'bytedcli')).toEqual({ tool: 'bytedcli', state: 'off' });
    expect(body('bytedcli')).toBeUndefined();
    expect(body('bitscli')).toBeUndefined();
  });

  it('no capability on: every tool is native', async () => {
    const outcomes = await publish({ enabled: true, capabilities: [] });
    expect(outcomes.every(o => o.state === 'off')).toBe(true);
  });

  it('bytecloud on without a local login refuses with the authorization entry', async () => {
    bytedcliJwts.clear();
    const outcomes = await publish({ enabled: true, capabilities: ['bytecloud'] });
    expect(outcomes.find(o => o.tool === 'bytedcli')?.state).toBe('needs-authorization');
    expect(body('bytedcli')).toContain("BOTMUX_IDENTITY_MODE='denied'");
    expect(body('bytedcli')).toContain('[reason=not_authorized]');
    expect(body('bitscli')).toContain("BOTMUX_IDENTITY_MODE='denied'");
  });

  it('no human sender withholds a switched-on capability, ByteCloud and Meego alike', async () => {
    for (const capabilities of [['bytecloud'], ['meego']]) {
      const outcomes = await publish({ enabled: true, capabilities }, null);
      expect(outcomes.find(o => o.tool === 'bytedcli')?.state).toBe('needs-authorization');
      expect(body('bytedcli')).toContain("BOTMUX_IDENTITY_MODE='denied'");
      expect(body('bytedcli')).toContain('[reason=no_sender]');
      if (capabilities[0] === 'meego') expect(body('bytedcli')).not.toContain('ByteCloud');
      forgetProvenIdentityContent(dir, SESSION);
    }
  });

  describe('delegated turn (Meego-only bot)', () => {
    const delegation = (tools: string[], targetOpenId?: string) => ({
      credentialOpenId: ALICE, unionId: 'on_alice', tools, dispatchRoot: 'root', ...(targetOpenId ? { targetOpenId } : {}),
    });

    it('publishes the target person\'s Meego store when the delegation grants bytedcli', async () => {
      const outcomes = await publish({ enabled: true, capabilities: ['meego'] }, null, delegation(['bytedcli'], 'ou_target'));
      expect(outcomes.find(o => o.tool === 'bytedcli')?.state).toBe('user');
      expect(body('bytedcli')).toContain("BOTMUX_IDENTITY_OPEN_ID='ou_target'");
      expect(body('bytedcli')).toContain('BOTMUX_MEEGO_HOME=');
    });

    it.each([
      ['the delegation does not grant bytedcli', ['lark-cli'], 'ou_target'],
      ['the target person is unknown', ['bytedcli'], undefined],
    ])('denies when %s', async (_label, tools, target) => {
      const outcomes = await publish({ enabled: true, capabilities: ['meego'] }, null, delegation(tools, target));
      expect(outcomes.find(o => o.tool === 'bytedcli')?.state).toBe('needs-authorization');
      expect(body('bytedcli')).toContain("BOTMUX_IDENTITY_MODE='denied'");
    });
  });
});

describe('unattended turns (scheduled and background)', () => {
  const SCHEDULED = 'schedule:abc12345:11111111-1111-1111-1111-111111111111';
  const BACKGROUND = 'background:22222222-2222-2222-2222-222222222222';
  const run = (turnId: string, triggerUserAuth: unknown, privateChat = false) => publishTurnCliIdentity({
    botConfig: {
      larkAppId: 'cli_bot', larkAppSecret: 'secret', brand: 'feishu',
      triggerUserAuth: parseTriggerUserAuthConfig({ credentialSource: 'local', ...(triggerUserAuth as object) }) ?? undefined,
    } as any,
    sessionDataDir: dir, sessionId: SESSION, senderOpenId: ALICE, turnId, storageModel: 'proven', privateChat,
  });
  const at = (turnId: string, tool: 'bytedcli' | 'bitscli' | 'codebase') => recallProvenIdentityContent(dir, SESSION, turnId, tool);

  it.each([SCHEDULED, BACKGROUND, 'trg_abc123', 'workflow-event:run-1'])('%s with the creator\'s credentials: runs as the creator and is marked unattended, bitscli included', async turnId => {
    await run(turnId, { enabled: true, capabilities: ['bytecloud'] });
    for (const tool of ['bytedcli', 'bitscli'] as const) {
      expect(at(turnId, tool)).toContain("BOTMUX_IDENTITY_MODE='user'");
      expect(at(turnId, tool)).toContain("BOTMUX_IDENTITY_UNATTENDED='1'");
    }
    expect(at(turnId, 'bitscli')).toContain("AIME_USER_CLOUD_JWT='cloud-jwt'");
  });

  it.each([SCHEDULED, BACKGROUND, 'trg_abc123', 'workflow-event:run-1'])('%s without credentials: a refusal with no link and no login started, even in a private chat', async turnId => {
    bytedcliJwts.clear();
    const outcomes = await run(turnId, { enabled: true, capabilities: ['bytecloud'] }, true);
    expect(outcomes.find(o => o.tool === 'bytedcli')?.state).toBe('needs-authorization');
    for (const tool of ['bytedcli', 'bitscli', 'codebase'] as const) {
      expect(at(turnId, tool)).toContain("BOTMUX_IDENTITY_MODE='denied'");
      expect(at(turnId, tool)).toContain('[reason=unattended]');
      expect(at(turnId, tool)).not.toContain('https://');
      expect(at(turnId, tool)).not.toContain('not_authorized');
    }
    expect(beginBytedcliLogin).not.toHaveBeenCalled();
  });

  it('a human turn is unchanged: not marked, and a refusal still offers the authorization', async () => {
    bytedcliJwts.clear();
    await run(TURN, { enabled: true, capabilities: ['bytecloud'] }, true);
    expect(at(TURN, 'bytedcli')).not.toContain('UNATTENDED');
    expect(at(TURN, 'bytedcli')).toContain('https://cloud.example.test/auth');
  });

  it('capabilities are read at fire time: ByteCloud off publishes nothing for it', async () => {
    const outcomes = await run(SCHEDULED, { enabled: true, capabilities: ['meego'] });
    expect(at(SCHEDULED, 'bitscli')).toBeUndefined();
    expect(at(SCHEDULED, 'bytedcli')).not.toContain('CLOUD_JWT');
    expect(outcomes.find(o => o.tool === 'bytedcli')?.state).toBe('user');
  });

  describe('the one private notice, with every missing authorization in it', () => {
    const send = vi.fn(async (_to: string, _text: string) => undefined);
    const noticeBot = (caps: string[], source: 'local' | 'auto' | 'platform' = 'local') => ({
      larkAppId: 'cli_bot', larkAppSecret: 'bot-secret', larkToolBinding: true,
      triggerUserAuth: parseTriggerUserAuthConfig({ enabled: true, capabilities: caps, credentialSource: source }),
    } as any);
    let platformRequest: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      send.mockReset(); send.mockResolvedValue(undefined); __setPlatformCredentialDepsForTest(null); vi.mocked(beginBytedcliLogin).mockClear();
      __resetPlatformAuthorizationRequestForTest();
      platformRequest = vi.spyOn(credentialRequestClient, 'requestCredentialAuthorization')
        .mockResolvedValue({ ok: true, status: 'sent', requestId: 'cr_1', deduped: false });
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-11-14T01:00:00Z'));
    });
    afterEach(() => { __setPlatformCredentialDepsForTest(null); platformRequest.mockRestore(); vi.useRealTimers(); });
    const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
    const HOUR = 60 * 60_000;
    const bindPlatform = () => __setPlatformCredentialDepsForTest({
      readBinding: () => ({ platformUrl: 'https://platform.example.test', machineToken: 'mt', machineId: 'm-1' }),
      resolveUnionId: async () => 'on_alice',
    });
    const asked = (provider: 'bytedcli' | 'meego' | 'lark-cli', opts: { caps?: string[]; source?: 'local' | 'auto'; task?: string } = {}) => requestUnattendedAuthorization({
      appId: 'cli_bot', taskId: opts.task ?? 't1', taskName: 'nightly', openId: ALICE, locale: 'zh', provider, sendDirect: send,
      botConfig: { larkAppId: 'cli_bot', larkToolBinding: true, triggerUserAuth: parseTriggerUserAuthConfig({
        enabled: true, capabilities: opts.caps ?? ['bytecloud'], credentialSource: opts.source ?? 'local' }) } as any,
    });

    it('is one DM to the person with a device login link, however often the refusal is seen', async () => {
      bytedcliJwts.clear();
      expect(await asked('bytedcli')).toBe('delivered');
      await asked('bytedcli'); await asked('bytedcli');
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0][0]).toBe(ALICE);
      expect(send.mock.calls[0][1]).toContain('nightly');
      expect(send.mock.calls[0][1]).toContain('https://cloud.example.test/auth');
      expect(send.mock.calls[0][1]).toContain('该命令未执行');
      await asked('bytedcli', { task: 't2' });
      expect(send).toHaveBeenCalledTimes(2);
    });

    it('confirms a Meego requester only for an actual private send, not dedup or failure', async () => {
      const first = { state: 'link' as const, authUrl: 'https://meego.example.test/device-proof', deliveryId: 'proof-delivered' };
      vi.mocked(requestMeegoLogin).mockResolvedValueOnce(first).mockResolvedValueOnce(first);
      expect(await asked('meego', { caps: ['meego'] })).toBe('delivered');
      expect(confirmMeegoLoginLinkDelivery).toHaveBeenCalledExactlyOnceWith('proof-delivered');

      expect(await asked('meego', { caps: ['meego'] })).toBe('delivered');
      expect(send).toHaveBeenCalledTimes(1);
      expect(confirmMeegoLoginLinkDelivery).toHaveBeenCalledTimes(1);

      const second = { state: 'link' as const, authUrl: 'https://meego.example.test/device-failed', deliveryId: 'proof-failed' };
      vi.mocked(requestMeegoLogin).mockResolvedValueOnce(second);
      send.mockRejectedValueOnce(new Error('private delivery failed'));
      expect(await asked('meego', { caps: ['meego'], task: 't2' })).toBe('undelivered');
      expect(confirmMeegoLoginLinkDelivery).toHaveBeenCalledTimes(1);
    });

    it('an expired challenge means a fresh link: a later refusal sends it, at most once an hour', async () => {
      bytedcliJwts.clear();
      await asked('bytedcli');
      const fresh = { authUrl: 'https://cloud.example.test/auth-fresh', completeToken: 'tok2' } as any;
      vi.mocked(beginBytedcliLogin).mockResolvedValueOnce(fresh);
      await asked('bytedcli');
      expect(send).toHaveBeenCalledTimes(1);
      later(HOUR);
      vi.mocked(beginBytedcliLogin).mockResolvedValueOnce(fresh);
      await asked('bytedcli');
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls[1][1]).toContain('auth-fresh');
    });

    it('a link that changes at every fire is sent once an hour per task, person and capability', async () => {
      bytedcliJwts.clear();
      for (let fire = 0; fire < 5; fire++) {
        vi.mocked(beginBytedcliLogin).mockResolvedValueOnce({ authUrl: `https://cloud.example.test/auth-${fire}`, completeToken: 't' } as any);
        await asked('bytedcli');
        later(10 * 60_000);
      }
      expect(send).toHaveBeenCalledTimes(1);
      later(HOUR);
      vi.mocked(beginBytedcliLogin).mockResolvedValueOnce({ authUrl: 'https://cloud.example.test/auth-next', completeToken: 't' } as any);
      await asked('bytedcli');
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls[1][1]).toContain('auth-next');
    });

    it('a person who has credentials again gets nothing, and the next lapse is a new one', async () => {
      bytedcliJwts.clear();
      await asked('bytedcli');
      bytedcliJwts.set(ALICE, { cloudJwt: 'c' });
      expect(await asked('bytedcli')).toBe('ready');
      expect(send).toHaveBeenCalledTimes(1);
      bytedcliJwts.clear();
      await asked('bytedcli');
      expect(send).toHaveBeenCalledTimes(2);
    });

    it('concurrent refusals of one task give exactly one DM', async () => {
      bytedcliJwts.clear();
      send.mockImplementation(() => new Promise(resolve => setTimeout(resolve, 20)));
      const results = await Promise.all([asked('bytedcli'), asked('bytedcli'), asked('bytedcli')]);
      expect(results).toEqual(['delivered', 'delivered', 'delivered']);
      expect(send).toHaveBeenCalledTimes(1);
    });

    it('a failed send is retried at the next refusal', async () => {
      bytedcliJwts.clear();
      send.mockRejectedValueOnce(new LarkApiError('private delivery refused', 230013));
      expect(await asked('bytedcli')).toBe('undelivered');
      expect(await asked('bytedcli')).toBe('delivered');
      expect(send).toHaveBeenCalledTimes(2);
    });

    it('on a platform-bound host the platform is asked for its own card once; no link is sent and no device login is started', async () => {
      bindPlatform();
      bytedcliJwts.clear();
      expect(await asked('bytedcli', { source: 'auto' })).toBe('delivered');
      await asked('bytedcli', { source: 'auto' });
      expect(platformRequest).toHaveBeenCalledTimes(1);
      expect(platformRequest.mock.calls[0][0]).toEqual({ unionId: 'on_alice', appId: 'cli_bot', tools: ['bytedcli'] });
      expect(send).not.toHaveBeenCalled();
      expect(beginBytedcliLogin).not.toHaveBeenCalled();
    });

    it('on a platform-bound host a local login does not end the lapse: the platform is the only source', async () => {
      bindPlatform();
      bytedcliJwts.set(ALICE, { cloudJwt: 'cloud-jwt', codeJwt: 'code-jwt' });
      expect(await asked('bytedcli', { source: 'auto' })).toBe('delivered');
      expect(platformRequest).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['an undeliverable card', { ok: true, status: 'undeliverable', detail: 'x' }, 1],
      ['its daily card cap', { ok: false, reason: 'request_cap' }, 1],
      ['a failure, which is asked again', { ok: false, reason: 'failed', detail: 'http 503' }, 2],
    ])('a platform answering with %s is platform_undelivered and botmux sends nothing itself', async (_name, answer, requests) => {
      bindPlatform();
      bytedcliJwts.clear();
      platformRequest.mockResolvedValue(answer as any);
      expect(await asked('bytedcli', { source: 'auto' })).toBe('platform_undelivered');
      expect(await asked('bytedcli', { source: 'auto' })).toBe('platform_undelivered');
      expect(platformRequest).toHaveBeenCalledTimes(requests);
      expect(send).not.toHaveBeenCalled();
    });

    it('a platform card for a still-missing authorization is asked for again the next day, not before', async () => {
      bindPlatform();
      bytedcliJwts.clear();
      expect(await asked('bytedcli', { source: 'auto' })).toBe('delivered');
      later(20 * HOUR);
      expect(await asked('bytedcli', { source: 'auto' })).toBe('delivered');
      expect(platformRequest).toHaveBeenCalledTimes(1);
      later(4 * HOUR);
      expect(await asked('bytedcli', { source: 'auto' })).toBe('delivered');
      expect(platformRequest).toHaveBeenCalledTimes(2);
      expect(send).not.toHaveBeenCalled();
    });

    it('lark-cli scopes reach the platform card, and a ready answer leaves the lapse open', async () => {
      bindPlatform();
      platformRequest.mockResolvedValueOnce({ ok: true, status: 'ready' });
      const notice = () => noticeUnattendedLapse({
        appId: 'cli_bot', taskId: 't1', taskName: 'nightly', openId: ALICE, locale: 'zh', provider: 'lark-cli', url: null,
        scopes: ['im:chat:read'], sendDirect: send,
        botConfig: { larkAppId: 'cli_bot', larkToolBinding: true, triggerUserAuth: parseTriggerUserAuthConfig({
          enabled: true, capabilities: ['lark-user'], credentialSource: 'auto' }) } as any,
      });
      expect(await notice()).toBe('delivered');
      expect(await notice()).toBe('delivered');
      expect(platformRequest).toHaveBeenCalledTimes(2);
      expect(platformRequest.mock.calls[1][0]).toEqual({ unionId: 'on_alice', appId: 'cli_bot', tools: ['lark-cli'], scopes: ['im:chat:read'] });
      expect(send).not.toHaveBeenCalled();
    });

    it('an auto disabled-scope response delivers a local Bot OAuth link without another platform card', async () => {
      bindPlatform();
      platformRequest.mockResolvedValueOnce({ ok: false, reason: 'scope_not_enabled', notEnabledScopes: ['im:chat:read'] });
      let originCurrent = true;
      const outcome = await noticeUnattendedLapse({
        appId: 'cli_bot', taskId: 't1', taskName: 'nightly', openId: ALICE, locale: 'zh', provider: 'lark-cli', url: null,
        scopes: ['im:chat:read'], sendDirect: send, isCurrent: () => originCurrent,
        botConfig: { larkAppId: 'cli_bot', larkAppSecret: 'bot-secret', larkToolBinding: true, triggerUserAuth: parseTriggerUserAuthConfig({
          enabled: true, capabilities: ['lark-user'], credentialSource: 'auto' }) } as any,
      });
      expect(outcome).toBe('delivered');
      expect(platformRequest).toHaveBeenCalledTimes(1);
      expect(generateBotAuthUrl).toHaveBeenCalledWith(
        'cli_bot', 'bot-secret', 'feishu', ['im:chat:read'], ALICE, undefined, undefined,
      );
      expect(trackBotAuthUrl).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        appId: 'cli_bot', appSecret: 'bot-secret', openId: ALICE,
        state: 'local-state', authUrl: 'https://local-bot.example.test/authorize',
      }));
      const tracked = vi.mocked(trackBotAuthUrl).mock.calls[0]![0];
      expect(tracked.expiresAt).toBeGreaterThan(Date.now());
      expect(tracked.isCurrent!()).toBe(true);
      originCurrent = false;
      expect(tracked.isCurrent!()).toBe(false);
      originCurrent = true;
      clearAuthorizationNoticesForUser(ALICE);
      expect(tracked.isCurrent!()).toBe(false);
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0][1]).toContain('https://local-bot.example.test/authorize');
    });

    it('suppresses a valid local link but regenerates it after its challenge expires', async () => {
      bindPlatform();
      platformRequest.mockResolvedValue({ ok: false, reason: 'scope_not_enabled', notEnabledScopes: ['im:chat:read'] });
      const notice = () => noticeUnattendedLapse({
        appId: 'cli_bot', taskId: 't1', taskName: 'nightly', openId: ALICE, locale: 'zh', provider: 'lark-cli', url: null,
        scopes: ['im:chat:read'], sendDirect: send,
        botConfig: { larkAppId: 'cli_bot', larkAppSecret: 'bot-secret', larkToolBinding: true, triggerUserAuth: parseTriggerUserAuthConfig({
          enabled: true, capabilities: ['lark-user'], credentialSource: 'auto' }) } as any,
      });
      expect(await notice()).toBe('delivered');
      expect(send).toHaveBeenCalledTimes(1);
      later(60_000);
      expect(await notice()).toBe('delivered');
      expect(send).toHaveBeenCalledTimes(1);
      expect(generateBotAuthUrl).toHaveBeenCalledTimes(1);
      expect(platformRequest).toHaveBeenCalledTimes(1);

      later(6 * 60_000);
      expect(await notice()).toBe('delivered');
      expect(send).toHaveBeenCalledTimes(2);
      expect(generateBotAuthUrl).toHaveBeenCalledTimes(2);
      expect(platformRequest).toHaveBeenCalledTimes(2);
    });

    it('an explicit-platform disabled-scope response stays failed and never mints a local link', async () => {
      bindPlatform();
      platformRequest.mockResolvedValueOnce({ ok: false, reason: 'scope_not_enabled', notEnabledScopes: ['im:chat:read'] });
      const outcome = await noticeUnattendedLapse({
        appId: 'cli_bot', taskId: 't1', taskName: 'nightly', openId: ALICE, locale: 'zh', provider: 'lark-cli', url: null,
        scopes: ['im:chat:read'], sendDirect: send,
        botConfig: { larkAppId: 'cli_bot', larkAppSecret: 'bot-secret', larkToolBinding: true, triggerUserAuth: parseTriggerUserAuthConfig({
          enabled: true, capabilities: ['lark-user'], credentialSource: 'platform' }) } as any,
      });
      expect(outcome).toBe('platform_undelivered');
      expect(generateBotAuthUrl).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    });

    it('a platform card for other missing scopes is asked for the same day; the same scopes in any order are not', async () => {
      bindPlatform();
      const notice = (scopes: string[]) => noticeUnattendedLapse({
        appId: 'cli_bot', taskId: 't1', taskName: 'nightly', openId: ALICE, locale: 'zh', provider: 'lark-cli', url: null,
        scopes, sendDirect: send,
        botConfig: { larkAppId: 'cli_bot', larkToolBinding: true, triggerUserAuth: parseTriggerUserAuthConfig({
          enabled: true, capabilities: ['lark-user'], credentialSource: 'auto' }) } as any,
      });
      expect(await notice(['im:chat:read', 'docx:document'])).toBe('delivered');
      expect(await notice(['docx:document', 'im:chat:read'])).toBe('delivered');
      expect(platformRequest).toHaveBeenCalledTimes(1);
      expect(await notice(['calendar:calendar'])).toBe('delivered');
      expect(platformRequest).toHaveBeenCalledTimes(2);
      expect(platformRequest.mock.calls[1][0]).toMatchObject({ scopes: ['calendar:calendar'] });
    });

    it('on a platform-bound host an actual Meego refusal is handled privately without requesting a platform card', async () => {
      bindPlatform();
      bytedcliJwts.clear();
      expect(await asked('meego', { source: 'auto', caps: ['bytecloud', 'meego'] })).toBe('delivered');
      expect(platformRequest).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0][1]).toContain('https://meego.example.test/device');
      expect(send.mock.calls[0][1]).not.toContain('platform.example.test');
    });

    it('ByteCloud and Meego refusals notify separately; a refreshed Meego link does not request another platform card', async () => {
      bindPlatform();
      bytedcliJwts.clear();
      const caps = ['bytecloud', 'meego'];
      expect(await asked('bytedcli', { source: 'auto', caps })).toBe('delivered');
      expect(send).not.toHaveBeenCalled();
      expect(requestMeegoLogin).not.toHaveBeenCalled();
      expect(await asked('meego', { source: 'auto', caps })).toBe('delivered');
      vi.mocked(requestMeegoLogin).mockResolvedValueOnce({ state: 'link', authUrl: 'https://meego.example.test/device-2' } as any);
      later(HOUR);
      expect(await asked('meego', { source: 'auto', caps })).toBe('delivered');
      expect(platformRequest).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls[1][1]).toContain('https://meego.example.test/device-2');
    });

    it('a platform without the endpoint keeps the plain credentials page notice', async () => {
      bindPlatform();
      bytedcliJwts.clear();
      platformRequest.mockResolvedValue({ ok: false, reason: 'not_deployed' });
      await asked('bytedcli', { source: 'auto' }); await asked('bytedcli', { source: 'auto' });
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0][1]).toContain('https://platform.example.test');
      expect(beginBytedcliLogin).not.toHaveBeenCalled();
    });

    it('after revocation ByteCloud notifies first; Meego notifies only when called, and restored credentials end both lapses', async () => {
      bytedcliJwts.clear();
      expect(await asked('bytedcli', { caps: ['bytecloud', 'meego'] })).toBe('delivered');
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0][1]).toContain('https://cloud.example.test/auth');
      expect(send.mock.calls[0][1]).not.toContain('https://meego.example.test/device');
      expect(requestMeegoLogin).not.toHaveBeenCalled();
      await asked('meego', { caps: ['bytecloud', 'meego'] });
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls[1][1]).toContain('https://meego.example.test/device');
      bytedcliJwts.set(ALICE, { cloudJwt: 'cloud-jwt', codeJwt: 'code-jwt' });
      meegoLoggedIn.add(ALICE);
      const outcomes = await run(SCHEDULED, { enabled: true, capabilities: ['bytecloud', 'meego'] });
      expect(outcomes.find(o => o.tool === 'bytedcli')?.state).toBe('user');
      expect(at(SCHEDULED, 'bytedcli')).toContain("BOTMUX_IDENTITY_MODE='user'");
      clearRestoredLapses({ appId: 'cli_bot', taskId: 't1', openId: ALICE, outcomes });
      expect(await asked('bytedcli', { caps: ['bytecloud', 'meego'] })).toBe('ready');
      expect(await asked('meego', { caps: ['bytecloud', 'meego'] })).toBe('ready');
      expect(send).toHaveBeenCalledTimes(2);
    });

    it('Meego alone: one DM with its link, deduped; a person already logged in gets nothing', async () => {
      await asked('meego', { caps: ['meego'] }); await asked('meego', { caps: ['meego'] });
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0][1]).toContain('https://meego.example.test/device');
      expect(send.mock.calls[0][1]).toContain('/login meego');
      meegoLoggedIn.add(ALICE);
      expect(await asked('meego', { caps: ['meego'] })).toBe('ready');
      expect(send).toHaveBeenCalledTimes(1);
    });

    it('Meego lapse dedup and the fallback command are scoped to the tenant', async () => {
      const request = (tenant?: 'dcar') => requestUnattendedAuthorization({
        appId: 'cli_bot', taskId: 't-tenant', taskName: 'tenant-sync', openId: ALICE, locale: 'zh', provider: 'meego', tenant, sendDirect: send,
        botConfig: { larkAppId: 'cli_bot', larkToolBinding: true, triggerUserAuth: parseTriggerUserAuthConfig({
          enabled: true, capabilities: ['meego'], credentialSource: 'local' }) } as any,
      });
      await request();
      await request('dcar');
      // Even the same URL is a distinct authorization entry for another tenant.
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls[1][1]).toContain('/login meego dcar');
    });

    it('clearing a user\'s notices (on revoke or background completion) lets a post-revoke lapse deliver a fresh DM immediately', async () => {
      await asked('meego', { caps: ['meego'] });
      expect(send).toHaveBeenCalledTimes(1);

      // Simulate background completion / revocation clearing Alice's Meego notice state within the 1h window.
      later(5 * 60_000);
      clearAuthorizationNoticesForUser(ALICE);
      vi.mocked(requestMeegoLogin).mockResolvedValueOnce({ state: 'link', authUrl: 'https://meego.example.test/device-post-revoke' } as any);
      expect(await asked('meego', { caps: ['meego'] })).toBe('delivered');
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls[1][1]).toContain('https://meego.example.test/device-post-revoke');
    });

    it('a background Meego completion event clears lapse dedup, so a fast re-lapse is notified again within the 1h window', async () => {
      await asked('meego', { caps: ['meego'] });
      expect(send).toHaveBeenCalledTimes(1);

      // The real poller fires this event when the browser approval lands; the module-level
      // subscription in capability-authorization must drop the Meego lapse/offer records.
      later(5 * 60_000);
      meegoCompletionBus.emit(ALICE);
      vi.mocked(requestMeegoLogin).mockResolvedValueOnce({ state: 'link', authUrl: 'https://meego.example.test/device-relapse' } as any);
      expect(await asked('meego', { caps: ['meego'] })).toBe('delivered');
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls[1][1]).toContain('https://meego.example.test/device-relapse');
    });

    it.each(['background completion', 'revocation'])('%s during notice assembly cannot resurrect stale Meego dedup state', async cleanup => {
      bytedcliJwts.clear();
      let releaseBytecloud!: () => void;
      const bytecloudPending = new Promise<void>(resolve => { releaseBytecloud = resolve; });
      vi.mocked(beginBytedcliLogin).mockImplementationOnce(async () => {
        await bytecloudPending;
        return { authUrl: 'https://cloud.example.test/auth', completeToken: 'tok' };
      });

      const firstNotice = asked('meego', { caps: ['bytecloud', 'meego'] });
      for (let i = 0; i < 20 && vi.mocked(beginBytedcliLogin).mock.calls.length === 0; i++) await Promise.resolve();
      expect(vi.mocked(beginBytedcliLogin)).toHaveBeenCalledTimes(1);
      if (cleanup === 'background completion') meegoCompletionBus.emit(ALICE);
      else clearAuthorizationNoticesForUser(ALICE);
      releaseBytecloud();
      expect(await firstNotice).toBe('delivered');
      const sendsAfterStaleAssembly = send.mock.calls.length;
      expect(sendsAfterStaleAssembly).toBeLessThanOrEqual(1);
      if (sendsAfterStaleAssembly === 1) {
        expect(send.mock.calls[0][1]).not.toContain('https://meego.example.test/device');
      }

      later(5 * 60_000);
      bytedcliJwts.set(ALICE, { cloudJwt: 'cloud-jwt', codeJwt: 'code-jwt' });
      vi.mocked(requestMeegoLogin).mockResolvedValueOnce({ state: 'link', authUrl: 'https://meego.example.test/device-after-clear' } as any);
      expect(await asked('meego', { caps: ['bytecloud', 'meego'] })).toBe('delivered');
      expect(send).toHaveBeenCalledTimes(sendsAfterStaleAssembly + 1);
      expect(send.mock.calls[sendsAfterStaleAssembly][1]).toContain('device-after-clear');
    });

    it('lark-user lapses use the same notice', async () => {
      await asked('lark-cli', { caps: ['lark-user'] });
      expect(send.mock.calls[0][1]).toContain('https://lark.example.test/device');
    });

    it('delivers stateful Bot-app OAuth as a private dynamic card and keeps its dedup claim', async () => {
      const authorization = {
        authUrl: 'https://local-bot.example.test/authorize', state: 'a'.repeat(64),
        expiresIn: 300, scopes: ['im:chat:read'], flow: 'authorization_code' as const,
        poll: vi.fn(async () => ({ status: 'pending' as const })),
      };
      const sendCard = vi.fn(async () => 'om_static');
      vi.mocked(deliverBotOAuthCard).mockResolvedValue({ delivery: 'dm', messageId: 'om_oauth' });
      let originCurrent = true;
      const entry = {
        provider: 'lark-cli' as const, url: authorization.authUrl, authorization,
        scopeFallback: true as const, expiresAt: Date.now() + 300_000,
      };
      const notice = () => deliverUnattendedLapse({
        appId: 'cli_bot', taskId: 'oauth-card', taskName: 'nightly OAuth', openId: ALICE, locale: 'zh',
        botConfig: noticeBot(['lark-user']), entries: [entry], scopes: ['im:chat:read'],
        sendDirect: send, sendCard, chatId: 'oc_task', botName: 'Current bot', isCurrent: () => originCurrent,
      });
      expect(await notice()).toBe('delivered');
      expect(await notice()).toBe('delivered');
      expect(deliverBotOAuthCard).toHaveBeenCalledTimes(1);
      expect(send).not.toHaveBeenCalled();
      expect(sendCard).not.toHaveBeenCalled();
      const input = vi.mocked(deliverBotOAuthCard).mock.calls[0]![0];
      expect(input).toMatchObject({
        appId: 'cli_bot', botName: 'Current bot', openId: ALICE,
        privateChat: false, chatId: 'oc_task', authorization,
        successDetail: t('unattended.auth_success', undefined, 'zh'),
      });
      expect(input.notice).toContain('nightly OAuth');
      expect(input.notice).toContain(t('auth_link.scope_fallback_notice', { scopes: 'im:chat:read' }, 'zh'));
      await expect(input.replyText('must not become a group hint')).resolves.toBeUndefined();
      expect(input.isCurrent!()).toBe(true);
      originCurrent = false;
      expect(input.isCurrent!()).toBe(false);
      expect(() => input.beforeWrite!()).toThrow(AuthLinkWriteCancelledError);
      originCurrent = true;
      clearAuthorizationNoticesForUser(ALICE);
      expect(input.isCurrent!()).toBe(false);
      expect(() => input.beforeWrite!()).toThrow(AuthLinkWriteCancelledError);
    });

    it('adds another missing capability to the same dynamic OAuth notice', async () => {
      const authorization = {
        authUrl: 'https://local-bot.example.test/authorize', state: 'c'.repeat(64),
        expiresIn: 300, scopes: ['im:chat:read'], flow: 'authorization_code' as const,
        poll: vi.fn(async () => ({ status: 'pending' as const })),
      };
      const otherUrl = 'https://platform.example.test/credentials';
      const entries = [
        { provider: 'lark-cli' as const, url: authorization.authUrl, authorization, scopeFallback: true as const },
        { provider: 'bytedcli' as const, url: otherUrl, platformLegacy: true as const },
      ];
      vi.mocked(deliverBotOAuthCard).mockResolvedValue({ delivery: 'dm', messageId: 'om_compound' });
      const sendCard = vi.fn(async () => 'om_static');
      expect(await deliverUnattendedLapse({
        appId: 'cli_bot', taskId: 'oauth-compound', taskName: 'nightly', openId: ALICE, locale: 'zh',
        botConfig: noticeBot(['lark-user', 'bytecloud']), entries, sendDirect: send, sendCard,
      })).toBe('delivered');
      expect(deliverBotOAuthCard).toHaveBeenCalledTimes(1);
      expect(vi.mocked(deliverBotOAuthCard).mock.calls[0]?.[0].additionalLinks).toEqual([
        expect.objectContaining({ url: otherUrl }),
      ]);
      expect(send).not.toHaveBeenCalled();
      expect(sendCard).not.toHaveBeenCalled();
    });

    it('rolls back a dynamic OAuth claim only when both card and private text fail', async () => {
      const authorization = {
        authUrl: 'https://local-bot.example.test/authorize', state: 'b'.repeat(64),
        expiresIn: 300, scopes: [], flow: 'authorization_code' as const,
        poll: vi.fn(async () => ({ status: 'pending' as const })),
      };
      const entry = { provider: 'lark-cli' as const, url: authorization.authUrl, authorization };
      const notice = () => deliverUnattendedLapse({
        appId: 'cli_bot', taskId: 'oauth-retry', taskName: 'nightly', openId: ALICE, locale: 'zh',
        botConfig: noticeBot(['lark-user']), entries: [entry], sendDirect: send,
      });
      // Provider errors deliberately echo an OAuth URL: logs must keep only a controlled label.
      const sensitiveUrl = 'https://local-bot.example.test/authorize?state=must-not-leak';
      const warn = vi.spyOn(logger, 'warn');
      try {
        vi.mocked(deliverBotOAuthCard).mockRejectedValueOnce(new LarkApiError(`card rejected: ${sensitiveUrl}`, 230099));
        send.mockRejectedValueOnce(new LarkApiError(`private text rejected: ${sensitiveUrl}`, 230013));
        expect(await notice()).toBe('undelivered');
        expect(send).toHaveBeenCalledTimes(1);

        vi.mocked(deliverBotOAuthCard).mockResolvedValueOnce({ delivery: 'ephemeral', messageId: 'om_retry' });
        expect(await notice()).toBe('delivered');
        expect(deliverBotOAuthCard).toHaveBeenCalledTimes(2);
        expect(send).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls.map(call => String(call[0])).join('\n')).not.toContain(sensitiveUrl);
      } finally {
        warn.mockRestore();
      }
    });

    it('treats dynamic dm_failed plus ordinary text failure as unknown without repeating the card', async () => {
      const authorization = {
        authUrl: 'https://local-bot.example.test/authorize', state: 'd'.repeat(64),
        expiresIn: 300, scopes: [], flow: 'authorization_code' as const,
        poll: vi.fn(async () => ({ status: 'pending' as const })),
      };
      const entry = { provider: 'lark-cli' as const, url: authorization.authUrl, authorization };
      vi.mocked(deliverBotOAuthCard).mockResolvedValue({ delivery: 'dm_failed' });
      send.mockRejectedValue(new Error('response lost'));
      const notice = () => deliverUnattendedLapse({
        appId: 'cli_bot', taskId: 'oauth-unknown', taskName: 'nightly', openId: ALICE, locale: 'zh',
        botConfig: noticeBot(['lark-user']), entries: [entry], sendDirect: send,
      });
      expect(await notice()).toBe('undelivered');
      expect(await notice()).toBe('undelivered');
      expect(deliverBotOAuthCard).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledTimes(1);
    });

    it('accepts private text after an unknown dynamic card outcome', async () => {
      const authorization = {
        authUrl: 'https://local-bot.example.test/authorize', state: 'e'.repeat(64),
        expiresIn: 300, scopes: [], flow: 'authorization_code' as const,
        poll: vi.fn(async () => ({ status: 'pending' as const })),
      };
      const entry = { provider: 'lark-cli' as const, url: authorization.authUrl, authorization };
      vi.mocked(deliverBotOAuthCard).mockResolvedValue({ delivery: 'dm_failed' });
      const notice = () => deliverUnattendedLapse({
        appId: 'cli_bot', taskId: 'oauth-text-fallback', taskName: 'nightly', openId: ALICE, locale: 'zh',
        botConfig: noticeBot(['lark-user']), entries: [entry], sendDirect: send,
      });
      expect(await notice()).toBe('delivered');
      expect(await notice()).toBe('delivered');
      expect(deliverBotOAuthCard).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledTimes(1);
    });

    it('does not add text after a proven pre-write card cancellation and retries the claim', async () => {
      const authorization = {
        authUrl: 'https://local-bot.example.test/authorize', state: 'f'.repeat(64),
        expiresIn: 300, scopes: [], flow: 'authorization_code' as const,
        poll: vi.fn(async () => ({ status: 'pending' as const })),
      };
      const entry = { provider: 'lark-cli' as const, url: authorization.authUrl, authorization };
      vi.mocked(deliverBotOAuthCard).mockResolvedValue({ delivery: 'cancelled_before_write' });
      const notice = () => deliverUnattendedLapse({
        appId: 'cli_bot', taskId: 'oauth-cancelled', taskName: 'nightly', openId: ALICE, locale: 'zh',
        botConfig: noticeBot(['lark-user']), entries: [entry], sendDirect: send,
      });
      expect(await notice()).toBe('undelivered');
      expect(await notice()).toBe('undelivered');
      expect(deliverBotOAuthCard).toHaveBeenCalledTimes(2);
      expect(send).not.toHaveBeenCalled();
    });

    it('uses private open_url cards for direct links, including a legacy platform page', async () => {
      bindPlatform();
      bytedcliJwts.clear();
      const sendCard = vi.fn(async () => 'om_button');
      platformRequest.mockResolvedValue({ ok: false, reason: 'not_deployed' });
      expect(await requestUnattendedAuthorization({
        appId: 'cli_bot', taskId: 'legacy-card', taskName: 'nightly', openId: ALICE, locale: 'zh',
        provider: 'bytedcli', sendDirect: send, sendCard,
        botConfig: noticeBot(['bytecloud'], 'auto'),
      })).toBe('delivered');
      expect(platformRequest).toHaveBeenCalledTimes(1);
      expect(send).not.toHaveBeenCalled();
      expect(sendCard).toHaveBeenCalledTimes(1);
      const card = JSON.parse(sendCard.mock.calls[0]![1]);
      expect(card.schema).toBe('2.0');
      expect(card.body.elements[1].behaviors[0]).toMatchObject({
        type: 'open_url', default_url: 'https://platform.example.test/credentials',
      });
      expect(JSON.stringify(card)).toContain(t('auth_link.platform_action_button', undefined, 'zh'));
    });

    it('keeps the Meego command hint on its button card and confirms only actual private delivery', async () => {
      const sendCard = vi.fn(async () => 'om_meego_button');
      vi.mocked(requestMeegoLogin).mockResolvedValue({
        state: 'link', authUrl: 'https://meego.example.test/device-card', deliveryId: 'delivery-card',
      });
      const request = () => requestUnattendedAuthorization({
        appId: 'cli_bot', taskId: 'meego-card', taskName: 'nightly', openId: ALICE, locale: 'zh',
        provider: 'meego', tenant: 'dcar', sendDirect: send, sendCard, botConfig: noticeBot(['meego']),
      });
      expect(await request()).toBe('delivered');
      expect(await request()).toBe('delivered');
      expect(sendCard).toHaveBeenCalledTimes(1);
      expect(confirmMeegoLoginLinkDelivery).toHaveBeenCalledExactlyOnceWith('delivery-card');
      expect(send).not.toHaveBeenCalled();
      expect(sendCard.mock.calls[0]![1]).toContain('/login meego dcar');
      expect(sendCard.mock.calls[0]![1]).toContain(t('unattended.meego_completion_hint', { command: '/login meego dcar' }, 'zh'));
    });

    it('falls back to private text after a static card failure and retries a total failure', async () => {
      bytedcliJwts.clear();
      const sendCard = vi.fn(async () => { throw new LarkApiError('card rejected', 230099); });
      const request = () => requestUnattendedAuthorization({
        appId: 'cli_bot', taskId: 'static-retry', taskName: 'nightly', openId: ALICE, locale: 'zh',
        provider: 'bytedcli', sendDirect: send, sendCard, botConfig: noticeBot(['bytecloud']),
      });
      send.mockRejectedValueOnce(new LarkApiError('text rejected', 230013));
      expect(await request()).toBe('undelivered');
      expect(await request()).toBe('delivered');
      expect(sendCard).toHaveBeenCalledTimes(2);
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls[1][1]).toContain('https://cloud.example.test/auth');
    });

    it('retains a static claim after response loss and keeps the next agent outcome undelivered', async () => {
      bytedcliJwts.clear();
      const sendCard = vi.fn(async () => { throw new Error('card accepted; response lost'); });
      send.mockRejectedValue(new Error('text response lost'));
      const request = () => requestUnattendedAuthorization({
        appId: 'cli_bot', taskId: 'static-unknown', taskName: 'nightly', openId: ALICE, locale: 'zh',
        provider: 'bytedcli', sendDirect: send, sendCard, botConfig: noticeBot(['bytecloud']),
      });
      expect(await request()).toBe('undelivered');
      expect(await request()).toBe('undelivered');
      expect(sendCard).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledTimes(1);
    });
  });

  it('a long scheduled run outlives the JWT: renewal rewrites the bytedcli identity and its bitscli companion', async () => {
    const future = (secs: number) => `h.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + secs })).toString('base64url')}.s`;
    bytedcliJwts.set(ALICE, { cloudJwt: future(600), codeJwt: 'code-jwt' });
    await run(SCHEDULED, { enabled: true, capabilities: ['bytecloud'] });
    renewed = { cloudJwt: future(7200), codeJwt: 'code-jwt' };
    expect(await renewExpiringBytedcliIdentities()).toBe(1);
    expect(at(SCHEDULED, 'bytedcli')).toContain(renewed.cloudJwt);
    expect(at(SCHEDULED, 'bitscli')).toContain(`AIME_USER_CLOUD_JWT='${renewed.cloudJwt}'`);
    expect(at(SCHEDULED, 'bitscli')).toContain('UNATTENDED');
    forgetBytedcliIdentityRenewals();
  });

  describe('at creation, for the sender of the turn that creates the task', () => {
    const send = vi.fn(async () => undefined);
    const requestGrant = vi.fn(async () => ({ ok: false, reason: 'network', error: 'x' }) as any);
    let platformRequest: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      send.mockClear(); requestGrant.mockClear(); meegoLoggedIn.add(ALICE);
      __resetPlatformAuthorizationRequestForTest();
      platformRequest = vi.spyOn(credentialRequestClient, 'requestCredentialAuthorization')
        .mockResolvedValue({ ok: true, status: 'sent', requestId: 'cr_1', deduped: false });
      __setPlatformCredentialDepsForTest({
        readBinding: () => ({ platformUrl: 'https://platform.example.test', machineToken: 'mt', machineId: 'm-1' }),
        resolveUnionId: async () => 'on_alice', requestGrant,
      });
    });
    afterEach(() => { __setPlatformCredentialDepsForTest(null); platformRequest.mockRestore(); });
    const offer = (published: (tool: string) => string | undefined) => offerAuthorizationAtCreation({
      botConfig: { larkAppId: 'cli_bot', larkAppSecret: 's', brand: 'feishu', larkToolBinding: true,
        triggerUserAuth: parseTriggerUserAuthConfig({ enabled: true, credentialSource: 'auto', capabilities: ['bytecloud'] }) } as any,
      openId: ALICE, locale: 'zh', sendDirect: send, published,
    });

    it('a sender whose turn was refused for want of the platform grant gets the platform card, not a link from botmux', async () => {
      await offer(() => "BOTMUX_IDENTITY_MODE='denied'\n[reason=platform_not_authorized]");
      expect(platformRequest).toHaveBeenCalledTimes(1);
      expect(platformRequest.mock.calls[0][0]).toMatchObject({ tools: ['bytedcli'] });
      expect(send).not.toHaveBeenCalled();
      expect(requestGrant).not.toHaveBeenCalled();
      expect(beginBytedcliLogin).not.toHaveBeenCalled();
    });

    it('a platform without the endpoint keeps the private entry with the platform page', async () => {
      platformRequest.mockResolvedValue({ ok: false, reason: 'not_deployed' });
      await offer(() => "BOTMUX_IDENTITY_MODE='denied'\n[reason=platform_not_authorized]");
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0]).toEqual([ALICE, expect.stringContaining('https://platform.example.test')]);
    });

    it('an authorized sender gets nothing', async () => {
      await offer(() => "BOTMUX_IDENTITY_MODE='user'");
      expect(send).not.toHaveBeenCalled();
      expect(platformRequest).not.toHaveBeenCalled();
    });

    it('probes platform-backed capabilities at creation and delivers the direct in-place precheck card', async () => {
      const inPlaceDelivery = vi.fn(async () => undefined);
      await offerAuthorizationAtCreation({
        botConfig: { larkAppId: 'cli_bot', larkAppSecret: 's', brand: 'feishu', larkToolBinding: true,
          triggerUserAuth: parseTriggerUserAuthConfig({ enabled: true, credentialSource: 'auto', capabilities: ['bytecloud'] }) } as any,
        openId: ALICE, locale: 'zh', sendDirect: send,
        requestContext: { sessionId: SESSION, turnId: TURN, inPlaceDelivery },
      });
      expect(platformRequest).toHaveBeenCalledTimes(1);
      expect(platformRequest.mock.calls[0]![0]).toMatchObject({
        sessionId: SESSION, turnId: TURN, skipDm: true, tools: ['bytedcli'],
      });
      expect(inPlaceDelivery).toHaveBeenCalledWith({
        requestId: 'cr_1', authorizeUrl: 'https://platform.example.test/credentials?request=cr_1',
        tools: ['bytedcli'],
      });
      expect(send).not.toHaveBeenCalled();
      expect(requestGrant).not.toHaveBeenCalled();
    });

    it('does not probe or pop a card when trigger-user authorization is disabled', async () => {
      const inPlaceDelivery = vi.fn(async () => undefined);
      await offerAuthorizationAtCreation({
        botConfig: { larkAppId: 'cli_bot', larkAppSecret: 's', brand: 'feishu',
          triggerUserAuth: parseTriggerUserAuthConfig({ enabled: false, credentialSource: 'platform', capabilities: ['bytecloud'] }) } as any,
        openId: ALICE, locale: 'zh', sendDirect: send,
        requestContext: { sessionId: SESSION, turnId: TURN, inPlaceDelivery },
      });
      expect(platformRequest).not.toHaveBeenCalled();
      expect(inPlaceDelivery).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    });

    it.each(['[reason=platform_timeout]', '[reason=platform_unreachable]', '[reason=platform_unavailable]', undefined])(
      'creation asks the platform again after an outage or missing publication (%s)', async reason => {
        await offer(() => reason && `BOTMUX_IDENTITY_MODE='denied'\n${reason}`);
        expect(platformRequest).toHaveBeenCalledTimes(1);
        expect(send).not.toHaveBeenCalled();
        expect(requestGrant).not.toHaveBeenCalled();
      });
  });

  describe('at creation', () => {
    const send = vi.fn(async () => undefined);
    beforeEach(() => { send.mockClear(); __setPlatformCredentialDepsForTest(null); });
    afterEach(() => __setPlatformCredentialDepsForTest(null));
    const offer = (caps: string[], source: 'local' | 'auto' = 'local', sendCard?: (openId: string, card: string) => Promise<unknown>) => offerAuthorizationAtCreation({
      botConfig: { larkAppId: 'cli_bot', larkAppSecret: 's', brand: 'feishu', larkToolBinding: true,
        triggerUserAuth: parseTriggerUserAuthConfig({ enabled: true, credentialSource: source, capabilities: caps }) } as any,
      openId: ALICE, locale: 'zh', sendDirect: send, ...(sendCard ? { sendCard } : {}),
    });

    it('missing ByteCloud credentials are still offered without starting Meego authorization', async () => {
      bytedcliJwts.clear();
      await offer(['bytecloud', 'meego']);
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0]).toEqual([ALICE, expect.stringContaining('https://cloud.example.test/auth')]);
      expect(send.mock.calls[0][1]).not.toContain('https://meego.example.test/device');
      expect(requestMeegoLogin).not.toHaveBeenCalled();
    });

    it('uses a private button card for a direct creation entry without starting Meego', async () => {
      bytedcliJwts.clear();
      const sendCard = vi.fn(async () => 'om_creation_card');
      await offer(['bytecloud', 'meego'], 'local', sendCard);
      expect(send).not.toHaveBeenCalled();
      expect(sendCard).toHaveBeenCalledTimes(1);
      const card = JSON.parse(sendCard.mock.calls[0]![1]);
      expect(card.body.elements[0].content).toContain(t('creation.auth_entry', undefined, 'zh'));
      expect(card.body.elements[1].behaviors[0].default_url).toBe('https://cloud.example.test/auth');
      expect(requestMeegoLogin).not.toHaveBeenCalled();
    });

    it('a person logged in to Meego through another bot is asked once, at creation, whether this bot may use it', async () => {
      const { recordPerson, __resetPersonDirectoryForTest } = await import('../src/services/person-directory.js');
      const { ensureMeegoStore } = await import('../src/services/bytedcli-home.js');
      const { grantSharedLoginConsent, clearSharedLoginConsents } = await import('../src/services/shared-login-consent.js');
      const CAROL = 'ou_carol_on_bot';
      recordPerson('cli_bot', CAROL, 'on_carol');
      try {
        const card = vi.fn(async () => undefined);
        const create = () => offerAuthorizationAtCreation({
          botConfig: { larkAppId: 'cli_bot', larkAppSecret: 's', brand: 'feishu', larkToolBinding: true,
            triggerUserAuth: parseTriggerUserAuthConfig({ enabled: true, credentialSource: 'local', capabilities: ['meego'] }) } as any,
          openId: CAROL, locale: 'zh', sendDirect: send, sendCard: card,
        });
        vi.mocked(requestMeegoLogin).mockClear();
        await create();
        expect(card).not.toHaveBeenCalled();

        writeFileSync(join(ensureMeegoStore(CAROL), '.meegle', 'credentials-bytedcli.enc'), 'carol-login');
        await create();
        await create();
        expect(card).toHaveBeenCalledTimes(1);
        expect(card.mock.calls[0]).toEqual([CAROL, expect.stringContaining('shared_login_consent')]);
        expect(requestMeegoLogin).not.toHaveBeenCalled();

        grantSharedLoginConsent('cli_bot', CAROL);
        __resetUnattendedNoticesForTest();
        card.mockClear();
        await create();
        expect(card).not.toHaveBeenCalled();
      } finally {
        clearSharedLoginConsents('on_carol');
        __resetPersonDirectoryForTest();
      }
    });

    it('bytecloud-only creation offer omits the Meego fallback hint', async () => {
      bytedcliJwts.clear();
      await offer(['bytecloud']);
      expect(send).toHaveBeenCalledTimes(1);
      const text = (send.mock.calls[0] as unknown as [string, string])[1];
      expect(text).toContain('https://cloud.example.test/auth');
      expect(text).not.toContain('/login meego');
    });

    it('legacy tools-only config does not proactively DM Meego links at schedule creation', async () => {
      vi.mocked(requestMeegoLogin).mockClear();
      await offerAuthorizationAtCreation({
        botConfig: { larkAppId: 'cli_bot', larkAppSecret: 's', brand: 'feishu', larkToolBinding: true,
          triggerUserAuth: parseTriggerUserAuthConfig({ enabled: true, credentialSource: 'local', tools: ['lark-cli', 'bytedcli'] }) } as any,
        openId: ALICE, locale: 'zh', sendDirect: send,
      });
      expect(requestMeegoLogin).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();

      // ByteCloud is still offered when its credentials are missing, without pulling in Meego.
      bytedcliJwts.clear();
      await offerAuthorizationAtCreation({
        botConfig: { larkAppId: 'cli_bot', larkAppSecret: 's', brand: 'feishu', larkToolBinding: true,
          triggerUserAuth: parseTriggerUserAuthConfig({ enabled: true, credentialSource: 'local', tools: ['lark-cli', 'bytedcli'] }) } as any,
        openId: ALICE, locale: 'zh', sendDirect: send,
      });
      expect(requestMeegoLogin).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledTimes(1);
      expect((send.mock.calls[0] as unknown as [string, string])[1]).toContain('https://cloud.example.test/auth');
      expect((send.mock.calls[0] as unknown as [string, string])[1]).not.toContain('meego');
    });

    it('deduplicates ByteCloud creation offers before starting challenges and allows retries after revoke', async () => {
      bytedcliJwts.clear();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-11-24T01:00:00Z'));
      try {
        await offer(['bytecloud', 'meego']);
        expect(send).toHaveBeenCalledTimes(1);
        expect(beginBytedcliLogin).toHaveBeenCalledTimes(1);

        vi.setSystemTime(Date.now() + 15 * 60_000);
        await offer(['bytecloud', 'meego']);
        expect(send).toHaveBeenCalledTimes(1);
        expect(beginBytedcliLogin).toHaveBeenCalledTimes(1);

        vi.setSystemTime(Date.now() + 40 * 60_000);
        await offer(['bytecloud', 'meego']);
        expect(send).toHaveBeenCalledTimes(1);
        expect(beginBytedcliLogin).toHaveBeenCalledTimes(2);
        vi.mocked(beginBytedcliLogin).mockResolvedValueOnce({ authUrl: 'https://cloud.example.test/auth-2', completeToken: 't2' });
        await offer(['bytecloud', 'meego']);
        expect(send).toHaveBeenCalledTimes(2);
        expect(send.mock.calls[1][1]).toContain('https://cloud.example.test/auth-2');

        vi.setSystemTime(Date.now() + 10 * 60_000);
        await offer(['bytecloud', 'meego']);
        expect(send).toHaveBeenCalledTimes(2);
        expect(beginBytedcliLogin).toHaveBeenCalledTimes(3);

        clearAuthorizationNoticesForUser(ALICE);
        vi.mocked(beginBytedcliLogin).mockResolvedValueOnce({ authUrl: 'https://cloud.example.test/auth-3', completeToken: 't3' });
        await offer(['bytecloud', 'meego']);
        expect(send).toHaveBeenCalledTimes(3);
        expect(send.mock.calls[2][1]).toContain('https://cloud.example.test/auth-3');
        bytedcliJwts.set(ALICE, { cloudJwt: 'cloud-jwt' });
        vi.setSystemTime(Date.now() + 60 * 60_000);
        await offer(['bytecloud', 'meego']);
        expect(send).toHaveBeenCalledTimes(3);
        expect(requestMeegoLogin).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('refreshes a lark-cli creation offer once its 9m challenge has expired', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-11-24T01:00:00Z'));
      vi.mocked(beginLarkCliLogin).mockClear();
      vi.mocked(beginLarkCliLogin)
        .mockResolvedValueOnce({ authUrl: 'https://lark.example.test/device-1', completeToken: 'l1' })
        .mockResolvedValueOnce({ authUrl: 'https://lark.example.test/device-2', completeToken: 'l2' });
      const botConfig = { larkAppId: 'cli_bot', larkAppSecret: 's', brand: 'feishu', larkToolBinding: false,
        triggerUserAuth: parseTriggerUserAuthConfig({ enabled: true, credentialSource: 'local', capabilities: ['lark-user'] }) } as any;
      const offerLark = () => offerAuthorizationAtCreation({ botConfig, openId: ALICE, locale: 'zh', sendDirect: send });
      try {
        await offerLark();
        expect(send).toHaveBeenCalledTimes(1);
        vi.setSystemTime(Date.now() + 10 * 60_000);
        await offerLark();
        expect(vi.mocked(beginLarkCliLogin)).toHaveBeenCalledTimes(2);
        expect(send).toHaveBeenCalledTimes(2);
        expect(send.mock.calls[1][1]).toContain('device-2');
      } finally {
        vi.useRealTimers();
      }
    });

    it.each(['completion', 'challenge gone', 'revocation'])('Meego %s does not cause authorization on a later schedule creation', async event => {
      await offer(['meego']);
      if (event === 'completion') meegoCompletionBus.emit(ALICE);
      else if (event === 'challenge gone') meegoGoneBus.emit(ALICE);
      else clearAuthorizationNoticesForUser(ALICE);
      await offer(['meego']);
      expect(send).not.toHaveBeenCalled();
      expect(requestMeegoLogin).not.toHaveBeenCalled();
    });

    it('retries creation offer on next schedule creation when sendDirect fails', async () => {
      bytedcliJwts.clear();
      send.mockRejectedValueOnce(new LarkApiError('private delivery refused', 230013));
      await offer(['bytecloud', 'meego']);
      expect(send).toHaveBeenCalledTimes(1);

      await offer(['bytecloud', 'meego']);
      expect(send).toHaveBeenCalledTimes(2);
    });

    it('lark-user without the tool binding: a stored bot-app user token counts as a login, an unreadable store is not a lapse, its absence is, and no token is ever refreshed', async () => {
      const { userTokenAuthState, resolveUserToken } = await import('../src/utils/user-token.js');
      const lark = (binding: boolean) => offerAuthorizationAtCreation({
        botConfig: { larkAppId: 'cli_bot', larkAppSecret: 's', brand: 'feishu', larkToolBinding: binding,
          triggerUserAuth: parseTriggerUserAuthConfig({ enabled: true, credentialSource: 'local', capabilities: ['lark-user'] }) } as any,
        openId: ALICE, locale: 'zh', sendDirect: send,
      });
      vi.mocked(resolveUserToken).mockClear();
      vi.mocked(userTokenAuthState).mockReturnValueOnce({ state: 'authorized' });
      await lark(false);
      vi.mocked(userTokenAuthState).mockReturnValueOnce({ state: 'unknown' });
      await lark(false);
      expect(send).not.toHaveBeenCalled();
      await lark(false);
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0][1]).toContain('https://lark.example.test/device');
      expect(resolveUserToken).not.toHaveBeenCalled();
    });

    it('credentials present: nothing is sent', async () => {
      meegoLoggedIn.add(ALICE);
      await offer(['bytecloud', 'meego']);
      expect(send).not.toHaveBeenCalled();
    });

    it('a capability that is off is not asked for', async () => {
      bytedcliJwts.clear();
      await offer(['lark-user']);
      expect(send).not.toHaveBeenCalled();
      expect(beginBytedcliLogin).not.toHaveBeenCalled();
    });

    it('several tasks created together send one message', async () => {
      bytedcliJwts.clear();
      await offer(['bytecloud', 'meego']); await offer(['bytecloud', 'meego']); await offer(['bytecloud', 'meego']);
      expect(send).toHaveBeenCalledTimes(1);
    });

    it('platform-backed creation probes readiness without requesting a local grant or sending a card when covered', async () => {
      bytedcliJwts.clear();
      const requestGrant = vi.fn(async () => ({ ok: false, reason: 'network', error: 'x' }) as any);
      __setPlatformCredentialDepsForTest({
        readBinding: () => ({ platformUrl: 'https://platform.example.test', machineToken: 'mt', machineId: 'm-1' }),
        resolveUnionId: async () => 'on_alice', requestGrant,
      });
      const platformRequest = vi.spyOn(credentialRequestClient, 'requestCredentialAuthorization')
        .mockResolvedValue({ ok: true, status: 'ready', requestId: 'cr_creation' });
      try {
        await offer(['bytecloud'], 'auto');
        expect(platformRequest).toHaveBeenCalledTimes(1);
        expect(platformRequest.mock.calls[0]![0]).toMatchObject({ tools: ['bytedcli'] });
        expect(requestGrant).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
      } finally { platformRequest.mockRestore(); }
    });
  });
});

describe('multi-binding auto authorization entries (#5323)', () => {
  afterEach(() => { __setPlatformCredentialDepsForTest(null); bytedcliJwts.clear(); });

  it('offers a local device link for a hosted bot whose own platform is unbound while primary is bound', async () => {
    const PRIMARY = 'https://platform-primary.example.test';
    const HOSTED = 'https://platform-hosted.example.test';
    bytedcliJwts.clear();
    __setPlatformCredentialDepsForTest({
      readBinding: (platformUrl?: string) => (
        platformUrl === undefined
          ? { platformUrl: PRIMARY, machineToken: 'mt-a', machineId: 'm-primary' }
          : null
      ),
    });
    const botConfig = {
      larkAppId: 'cli_bot',
      larkTransport: { mode: 'hosted', platformUrl: HOSTED },
      triggerUserAuth: parseTriggerUserAuthConfig({
        enabled: true, capabilities: ['bytecloud'], credentialSource: 'auto',
      }),
    } as any;

    const entries = await missingAuthorizationEntries(botConfig, ALICE, { except: 'lark-cli' });
    const byted = entries.find(e => e.provider === 'bytedcli');
    expect(byted).toBeDefined();
    // The bot's own platform B is unbound: fall back to the local device link,
    // not a platform card addressed to the primary platform A.
    expect(byted?.platform).toBeUndefined();
    expect(byted?.url).toContain('cloud.example.test/auth');
  });
});
