/**
 * Security fence regressions for per-turn CLI identity publication, rollback,
 * local ByteCloud adoption, delegated/Meego-only writes, and canonical dataDir keys.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let minted: { cloudJwt: string; codeJwt?: string } | null = null;
let mintImpl: ((openId: string) => Promise<{ cloudJwt: string; codeJwt?: string } | null>) | null = null;
let larkHomeImpl: ((openId: string) => Promise<string | null>) | null = null;
const authEpochs = new Map<string, number>();
const persons = new Map<string, { unionId: string; appId: string }>();
const epochRoot = join(tmpdir(), 'botmux-security-fences-cli-auth-epoch');
const trackRenewal = vi.fn();

vi.mock('../src/utils/user-token.js', () => ({
  resolveUserTokenWithScopes: vi.fn(async () => null),
  resolveUserToken: vi.fn(async () => null),
  lookupAuthorizedUserName: vi.fn(() => undefined),
  isUsableOpenId: (openId: unknown) => typeof openId === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(openId),
}));
vi.mock('../src/services/bytedcli-auth.js', () => ({
  renewBytedcliJwts: vi.fn(async () => null),
  mintBytedcliJwts: vi.fn(async (openId: string) => (mintImpl ? mintImpl(openId) : minted)),
  beginBytedcliLogin: vi.fn(async () => ({ authUrl: 'https://cloud.example.test/local', completeToken: 'tok' })),
  bytedcliHomeFor: (openId: string) => join(dir, 'bytedcli-home', openId),
  bytedcliLoginFingerprint: () => undefined,
  bytedcliAccountBindingFingerprint: () => undefined,
  parseEnvelope: () => null,
  serializedCredentialWork: async (_openId: string, run: () => Promise<unknown>) => run(),
}));
vi.mock('../src/services/cli-auth-epoch.js', () => ({
  readCliAuthEpoch: (key: string) => authEpochs.get(key) ?? 0,
  bumpCliAuthEpoch: (key: string) => {
    const next = (authEpochs.get(key) ?? 0) + 1;
    authEpochs.set(key, next);
    return next;
  },
  cliAuthEpochAllows: () => true,
  cliAuthEpochChangedAt: () => Number.NEGATIVE_INFINITY,
  withCliAuthEpochLock: (key: string, fn: (epoch: number) => unknown) => fn(authEpochs.get(key) ?? 0),
  stampCliAuthEpoch: () => undefined,
  CLI_AUTH_EPOCH_ROOT: epochRoot,
  captureCliAuthEpochFile: (key: string) => ({ path: join(epochRoot, key), epoch: authEpochs.get(key) ?? 0 }),
}));
vi.mock('../src/services/person-directory.js', () => ({
  personDirectoryRoot: () => join(tmpdir(), 'botmux-security-fences-person-dir'),
  recordPerson: (appId: string, openId: string, unionId: string) => {
    persons.set(openId, { appId, unionId });
  },
  personOf: (openId: string) => persons.get(openId),
  personStoreKey: (openId: string) => persons.get(openId)?.unionId ?? openId,
  openIdsOfPerson: (unionId: string) => [...persons.entries()]
    .filter(([, rec]) => rec.unionId === unionId)
    .map(([openId, rec]) => ({ openId, appId: rec.appId })),
  __resetPersonDirectoryForTest: () => persons.clear(),
}));
vi.mock('../src/core/bytedcli-identity-renewal.js', () => ({
  trackBytedcliIdentityRenewal: (...args: unknown[]) => trackRenewal(...args),
}));
vi.mock('../src/services/lark-cli-auth.js', () => ({
  resolveLarkCliHomeForTurn: vi.fn(async (openId: string) => (larkHomeImpl ? larkHomeImpl(openId) : null)),
  pendingLarkCliChallenge: vi.fn(() => null),
  beginLarkCliLogin: vi.fn(async () => null),
}));

const {
  publishTurnCliIdentity,
  awaitTurnIdentityPublication,
  adoptLocalBytedcliAuthorization,
  retryTransientTurnIdentity,
  __resetTransientRefusalsForTest,
  TRANSIENT_REFUSAL_RETRY_INTERVAL_MS,
} = await import('../src/core/turn-cli-identity.js');
const {
  recallProvenIdentityContent,
  forgetProvenIdentityContent,
  writeSessionIdentity,
} = await import('../src/core/cli-identity.js');
const {
  rememberLarkToolDelegation,
  getLarkToolDelegation,
  clearLarkToolDelegations,
} = await import('../src/core/lark-tool-delegation.js');
const {
  activeIdentityTurns,
  clearActiveIdentityTurns,
} = await import('../src/core/active-identity-turns.js');
const {
  bytedcliStrictSession,
  forgetBytedcliSessionPolicyReader,
} = await import('../src/core/bytedcli-strict-session.js');
const { parseTriggerUserAuthConfig } = await import('../src/services/trigger-user-auth.js');
const { __setPlatformCredentialDepsForTest } = await import('../src/core/platform-credential-source.js');
const bytedcliAuth = await import('../src/services/bytedcli-auth.js');
const larkCliAuth = await import('../src/services/lark-cli-auth.js');

const ALICE = 'ou_alice_sec';
const BOB = 'ou_bob_sec';
const ALICE_UNION = 'on_alice_sec';
const SESSION = 'sess-sec-1';
const TURN = 'om_sec_t1';

let rootDir: string;
let dir: string;
let symlinkDir: string;

const makeConfig = (policyInput: Record<string, unknown> = { enabled: true, tools: ['bytedcli'], credentialSource: 'local' }) => ({
  larkAppId: 'cli_bot_sec',
  larkAppSecret: 'secret',
  brand: 'feishu' as const,
  triggerUserAuth: parseTriggerUserAuthConfig(policyInput) ?? undefined,
}) as any;

const body = (tool: 'bytedcli' | 'lark-cli' = 'bytedcli', turnId = TURN, dataDir = dir) =>
  recallProvenIdentityContent(dataDir, SESSION, turnId, tool);

beforeEach(() => {
  minted = null;
  mintImpl = null;
  larkHomeImpl = null;
  authEpochs.clear();
  persons.clear();
  trackRenewal.mockClear();
  vi.mocked(bytedcliAuth.mintBytedcliJwts).mockClear();
  vi.mocked(larkCliAuth.resolveLarkCliHomeForTurn).mockClear();
  __resetTransientRefusalsForTest();
  __setPlatformCredentialDepsForTest({ readBinding: () => null });
  rootDir = mkdtempSync(join(tmpdir(), 'botmux-sec-fences-'));
  dir = mkdtempSync(join(rootDir, 'data-'));
  symlinkDir = join(rootDir, 'data-link');
  symlinkSync(dir, symlinkDir);
});

afterEach(() => {
  __setPlatformCredentialDepsForTest(null);
  __resetTransientRefusalsForTest();
  forgetBytedcliSessionPolicyReader(dir, SESSION);
  forgetBytedcliSessionPolicyReader(symlinkDir, SESSION);
  clearLarkToolDelegations(dir, SESSION);
  clearActiveIdentityTurns(dir, SESSION);
  forgetProvenIdentityContent(dir, SESSION);
  rmSync(rootDir, { recursive: true, force: true });
});

describe('1. canonical sessionDataDir keys eliminate symlink and trailing-slash splits', () => {
  it('awaitTurnIdentityPublication waits across symlink and trailing-slash aliases', async () => {
    let release!: (value: { cloudJwt: string } | null) => void;
    let entered!: () => void;
    const mintEntered = new Promise<void>(resolve => { entered = resolve; });
    mintImpl = () => {
      entered();
      return new Promise(resolve => { release = resolve; });
    };
    const cfg = makeConfig();
    const pub = publishTurnCliIdentity({
      botConfig: cfg, sessionDataDir: dir, sessionId: SESSION,
      senderOpenId: ALICE, turnId: TURN, storageModel: 'proven',
    });
    await mintEntered;

    let aliasDone = false;
    let slashDone = false;
    const waitSymlink = awaitTurnIdentityPublication(symlinkDir, SESSION, 5_000).then(() => { aliasDone = true; });
    const waitSlash = awaitTurnIdentityPublication(`${dir}/`, SESSION, 5_000).then(() => { slashDone = true; });
    await Promise.resolve();
    await Promise.resolve();
    expect(aliasDone).toBe(false);
    expect(slashDone).toBe(false);

    release({ cloudJwt: 'canonical-jwt' });
    await Promise.all([pub, waitSymlink, waitSlash]);
    expect(aliasDone).toBe(true);
    expect(slashDone).toBe(true);
    expect(body('bytedcli')).toContain("BYTEDCLI_USER_CLOUD_JWT='canonical-jwt'");
  });

  it('concurrent publications via real path and symlink alias share ownership fences', async () => {
    let releaseOld!: (value: { cloudJwt: string } | null) => void;
    let enteredOld!: () => void;
    const oldEntered = new Promise<void>(resolve => { enteredOld = resolve; });
    mintImpl = (openId) => {
      if (openId === ALICE) {
        enteredOld();
        return new Promise(resolve => { releaseOld = resolve; });
      }
      return Promise.resolve({ cloudJwt: 'bob-winner-jwt' });
    };
    const cfg = makeConfig();
    let oldValid = true;
    const oldPub = publishTurnCliIdentity({
      botConfig: cfg, sessionDataDir: symlinkDir, sessionId: SESSION,
      senderOpenId: ALICE, turnId: TURN, storageModel: 'proven',
      validateBeforeWrite: () => oldValid,
    });
    await oldEntered;

    // Newer publication through canonical path with trailing slash supersedes the symlink one.
    await publishTurnCliIdentity({
      botConfig: cfg, sessionDataDir: `${dir}/`, sessionId: SESSION,
      senderOpenId: BOB, turnId: TURN, storageModel: 'proven',
    });
    expect(body('bytedcli')).toContain("BYTEDCLI_USER_CLOUD_JWT='bob-winner-jwt'");

    // Old symlink publication completes and rolls back; it must neither overwrite Bob nor drop active-turn pin.
    oldValid = false;
    releaseOld({ cloudJwt: 'stale-alice-jwt' });
    const oldOutcomes = await oldPub;
    expect(oldOutcomes.every(o => o.state === 'off')).toBe(true);
    expect(body('bytedcli')).toContain("BYTEDCLI_USER_CLOUD_JWT='bob-winner-jwt'");
    expect(body('bytedcli')).not.toContain('stale-alice-jwt');
    expect(activeIdentityTurns(dir, SESSION)).toContain(TURN);
  });

  it('transient refusal key is shared across symlink alias for adoption fence and cleanup', async () => {
    const cfg = makeConfig();
    let allowed = true;
    mintImpl = async () => { throw new Error('provider down'); };
    await publishTurnCliIdentity({
      botConfig: cfg, sessionDataDir: dir, sessionId: SESSION,
      senderOpenId: ALICE, turnId: TURN, storageModel: 'proven',
      validateBeforeWrite: () => allowed,
    });
    expect(body('bytedcli')).toContain('[reason=provider_unavailable]');

    // Flip fence false: adoption through symlink alias MUST find the transient refusal fence and return superseded.
    allowed = false;
    mintImpl = null;
    minted = { cloudJwt: 'blocked-via-symlink' };
    expect(await adoptLocalBytedcliAuthorization({
      sessionDataDir: symlinkDir, sessionId: SESSION, turnId: TURN,
      botConfig: cfg, senderOpenId: ALICE,
    })).toBe('superseded');
    expect(body('bytedcli')).not.toContain('blocked-via-symlink');
    expect(vi.mocked(bytedcliAuth.mintBytedcliJwts)).toHaveBeenCalledTimes(1);

    // Re-enable fence, adopt via symlink alias, and confirm transient refusal under canonical path is cleared.
    allowed = true;
    expect(await adoptLocalBytedcliAuthorization({
      sessionDataDir: symlinkDir, sessionId: SESSION, turnId: TURN,
      botConfig: cfg, senderOpenId: ALICE,
    })).toBe('adopted');
    expect(body('bytedcli')).toContain("BYTEDCLI_USER_CLOUD_JWT='blocked-via-symlink'");

    const mintCallsAfterAdopt = vi.mocked(bytedcliAuth.mintBytedcliJwts).mock.calls.length;
    await retryTransientTurnIdentity({
      sessionDataDir: `${dir}/`, sessionId: SESSION, turnId: TURN,
      tool: 'bytedcli', botConfig: cfg, force: true,
    });
    expect(vi.mocked(bytedcliAuth.mintBytedcliJwts).mock.calls.length).toBe(mintCallsAfterAdopt);
  });
});

describe('2. publishTurnCliIdentityNow start-stale short-circuit and delegation rollback', () => {
  it('short-circuits at start when validateBeforeWrite is already false without disturbing an active turn', async () => {
    const cfg = makeConfig({ enabled: true, tools: ['lark-cli', 'bytedcli'], credentialSource: 'local' });
    minted = { cloudJwt: 'live-delegated-jwt' };
    larkHomeImpl = async () => '/isolated/alice-home';
    const activeDelegation = {
      credentialOpenId: ALICE, targetOpenId: BOB, unionId: ALICE_UNION,
      tools: ['lark-cli', 'bytedcli'] as ('lark-cli' | 'bytedcli')[], dispatchRoot: 'om_root_live',
    };
    await publishTurnCliIdentity({
      botConfig: cfg, sessionDataDir: dir, sessionId: SESSION,
      senderOpenId: undefined, delegatedIdentity: activeDelegation,
      turnId: TURN, storageModel: 'proven',
    });
    expect(body('bytedcli')).toContain("BYTEDCLI_USER_CLOUD_JWT='live-delegated-jwt'");
    expect(getLarkToolDelegation(dir, SESSION, TURN)?.dispatchRoot).toBe('om_root_live');
    expect(activeIdentityTurns(dir, SESSION)).toContain(TURN);

    const mintsBefore = vi.mocked(bytedcliAuth.mintBytedcliJwts).mock.calls.length;
    const afterPub = vi.fn();
    const outcomes = await publishTurnCliIdentity({
      botConfig: cfg, sessionDataDir: dir, sessionId: SESSION,
      senderOpenId: BOB, turnId: TURN, storageModel: 'proven',
      validateBeforeWrite: () => false,
      afterPublication: afterPub,
    });

    expect(outcomes).toEqual([{ tool: 'lark-cli', state: 'off' }, { tool: 'bytedcli', state: 'off' }]);
    expect(afterPub).toHaveBeenCalledTimes(1);
    expect(afterPub).toHaveBeenCalledWith([], true);
    expect(vi.mocked(bytedcliAuth.mintBytedcliJwts).mock.calls.length).toBe(mintsBefore);
    // Existing turn's snapshot, delegation, and active-turn retention pin are completely untouched.
    expect(body('bytedcli')).toContain("BYTEDCLI_USER_CLOUD_JWT='live-delegated-jwt'");
    expect(getLarkToolDelegation(dir, SESSION, TURN)?.dispatchRoot).toBe('om_root_live');
    expect(activeIdentityTurns(dir, SESSION)).toContain(TURN);
  });

  it('clears lark-tool-delegation when mid-flight fence revocation rolls back a delegated publication', async () => {
    const cfg = makeConfig({ enabled: true, tools: ['lark-cli', 'bytedcli'], credentialSource: 'local' });
    let release!: (value: { cloudJwt: string } | null) => void;
    let entered!: () => void;
    const mintEntered = new Promise<void>(resolve => { entered = resolve; });
    mintImpl = () => {
      entered();
      return new Promise(resolve => { release = resolve; });
    };
    let valid = true;
    const afterPub = vi.fn();
    const delegated = {
      credentialOpenId: ALICE, targetOpenId: BOB, unionId: ALICE_UNION,
      tools: ['lark-cli', 'bytedcli'] as ('lark-cli' | 'bytedcli')[], dispatchRoot: 'om_root_revoked',
    };
    const pending = publishTurnCliIdentity({
      botConfig: cfg, sessionDataDir: dir, sessionId: SESSION,
      senderOpenId: undefined, delegatedIdentity: delegated,
      turnId: TURN, storageModel: 'proven',
      validateBeforeWrite: () => valid,
      afterPublication: afterPub,
    });
    await mintEntered;
    expect(getLarkToolDelegation(dir, SESSION, TURN)?.dispatchRoot).toBe('om_root_revoked');

    valid = false;
    release({ cloudJwt: 'revoked-jwt' });
    const outcomes = await pending;
    expect(outcomes).toEqual([{ tool: 'lark-cli', state: 'off' }, { tool: 'bytedcli', state: 'off' }]);
    expect(afterPub).toHaveBeenCalledWith([], true);
    expect(getLarkToolDelegation(dir, SESSION, TURN)).toBeUndefined();
    expect(body('bytedcli')).toBeUndefined();
    expect(activeIdentityTurns(dir, SESSION)).not.toContain(TURN);
  });

  it('clears lark-tool-delegation when afterPublication throws and never deletes a newer publication delegation', async () => {
    const cfg = makeConfig({ enabled: true, tools: ['bytedcli'], credentialSource: 'local' });
    minted = { cloudJwt: 'delegated-jwt' };
    const delegated = {
      credentialOpenId: ALICE, targetOpenId: BOB, unionId: ALICE_UNION,
      tools: ['bytedcli'] as ('bytedcli')[], dispatchRoot: 'om_root_throw',
    };
    await expect(publishTurnCliIdentity({
      botConfig: cfg, sessionDataDir: dir, sessionId: SESSION,
      senderOpenId: undefined, delegatedIdentity: delegated,
      turnId: TURN, storageModel: 'proven',
      afterPublication: () => { throw new Error('persistence failed'); },
    })).rejects.toThrow('persistence failed');
    expect(getLarkToolDelegation(dir, SESSION, TURN)).toBeUndefined();
    expect(body('bytedcli')).toBeUndefined();
    expect(activeIdentityTurns(dir, SESSION)).not.toContain(TURN);

    // Concurrent race: newer delegated publication takes ownership while older one awaits; older rollback keeps newer delegation.
    let releaseOld!: (value: { cloudJwt: string } | null) => void;
    let enteredOld!: () => void;
    const oldEntered = new Promise<void>(resolve => { enteredOld = resolve; });
    mintImpl = (openId) => {
      if (openId === ALICE) {
        enteredOld();
        return new Promise(resolve => { releaseOld = resolve; });
      }
      return Promise.resolve({ cloudJwt: 'newer-delegated-jwt' });
    };
    let oldValid = true;
    const oldPub = publishTurnCliIdentity({
      botConfig: cfg, sessionDataDir: dir, sessionId: SESSION,
      senderOpenId: undefined,
      delegatedIdentity: { ...delegated, credentialOpenId: ALICE, dispatchRoot: 'om_old' },
      turnId: TURN, storageModel: 'proven',
      validateBeforeWrite: () => oldValid,
    });
    await oldEntered;

    await publishTurnCliIdentity({
      botConfig: cfg, sessionDataDir: dir, sessionId: SESSION,
      senderOpenId: undefined,
      delegatedIdentity: { ...delegated, credentialOpenId: BOB, dispatchRoot: 'om_new' },
      turnId: TURN, storageModel: 'proven',
    });
    expect(getLarkToolDelegation(dir, SESSION, TURN)?.dispatchRoot).toBe('om_new');

    oldValid = false;
    releaseOld({ cloudJwt: 'old-delegated-jwt' });
    await oldPub;
    expect(getLarkToolDelegation(dir, SESSION, TURN)?.dispatchRoot).toBe('om_new');
    expect(body('bytedcli')).toContain("BYTEDCLI_USER_CLOUD_JWT='newer-delegated-jwt'");
    expect(activeIdentityTurns(dir, SESSION)).toContain(TURN);
  });
});

describe('3. adoptLocalBytedcliAuthorization ownership, live policy, unionId epoch, and refusal fence', () => {
  it('rejects ownerless denied and user snapshots to block cross-principal JWT injection', async () => {
    const cfg = makeConfig();
    minted = { cloudJwt: 'injected-jwt' };

    writeSessionIdentity(dir, SESSION, {
      tool: 'bytedcli', mode: 'denied', turnId: TURN,
      message: 'botmux: unavailable\n[reason=provider_unavailable]',
    } as any, 'proven');
    expect(await adoptLocalBytedcliAuthorization({
      sessionDataDir: dir, sessionId: SESSION, turnId: TURN, botConfig: cfg, senderOpenId: ALICE,
    })).toBe('none');
    expect(body('bytedcli')).toContain('[reason=provider_unavailable]');
    expect(body('bytedcli')).not.toContain('injected-jwt');

    writeSessionIdentity(dir, SESSION, {
      tool: 'bytedcli', mode: 'denied', turnId: TURN,
      message: 'botmux: not authorized\n[reason=not_authorized]',
    } as any, 'proven');
    expect(await adoptLocalBytedcliAuthorization({
      sessionDataDir: dir, sessionId: SESSION, turnId: TURN, botConfig: cfg, senderOpenId: ALICE,
    })).toBe('none');
    expect(body('bytedcli')).not.toContain('injected-jwt');

    // Ownerless 'user' snapshot must NOT report 'already' to an arbitrary caller.
    writeSessionIdentity(dir, SESSION, {
      tool: 'bytedcli', cloudJwt: 'other-jwt', turnId: TURN,
    } as any, 'proven');
    expect(await adoptLocalBytedcliAuthorization({
      sessionDataDir: dir, sessionId: SESSION, turnId: TURN, botConfig: cfg, senderOpenId: ALICE,
    })).toBe('none');
    expect(trackRenewal).not.toHaveBeenCalled();
  });

  it('uses readLivePolicy without stale fallback and returns superseded on throw, undefined, or strict broker', async () => {
    const cfg = makeConfig();
    writeSessionIdentity(dir, SESSION, {
      tool: 'bytedcli', mode: 'denied', turnId: TURN, openId: ALICE,
      message: 'botmux: unavailable\n[reason=provider_unavailable]',
    } as any, 'proven');
    minted = { cloudJwt: 'should-not-write' };

    // Throwing live reader before mint returns superseded (never throws or mints).
    expect(await adoptLocalBytedcliAuthorization({
      sessionDataDir: dir, sessionId: SESSION, turnId: TURN, botConfig: cfg, senderOpenId: ALICE,
      currentPolicy: () => { throw new Error('bot removed'); },
    })).toBe('superseded');
    expect(vi.mocked(bytedcliAuth.mintBytedcliJwts)).not.toHaveBeenCalled();

    // Live reader returning undefined must NOT fall back via ?? to a stale strict botConfig.triggerUserAuth.
    const staleStrictCfg = makeConfig({
      enabled: true, tools: ['bytedcli'], credentialSource: 'local',
      bytecloudExecution: 'read-machine-write-actor',
    });
    expect(await adoptLocalBytedcliAuthorization({
      sessionDataDir: dir, sessionId: SESSION, turnId: TURN, botConfig: staleStrictCfg, senderOpenId: ALICE,
      currentPolicy: () => undefined,
    })).toBe('superseded');
    expect(bytedcliStrictSession(dir, SESSION)).toBe(false);

    // Throwing live reader AFTER mint returns superseded without writing.
    let shouldThrow = false;
    let release!: (value: { cloudJwt: string } | null) => void;
    mintImpl = () => new Promise(resolve => { release = resolve; });
    const pendingThrow = adoptLocalBytedcliAuthorization({
      sessionDataDir: dir, sessionId: SESSION, turnId: TURN, botConfig: cfg, senderOpenId: ALICE,
      currentPolicy: () => {
        if (shouldThrow) throw new Error('bot deleted mid-mint');
        return cfg.triggerUserAuth;
      },
    });
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    shouldThrow = true;
    release({ cloudJwt: 'late-jwt-after-throw' });
    expect(await pendingThrow).toBe('superseded');
    expect(body('bytedcli')).not.toContain('late-jwt-after-throw');

    // Live reader flipping to strict broker mid-mint returns superseded without writing.
    let livePolicy = cfg.triggerUserAuth;
    let releaseStrict!: (value: { cloudJwt: string } | null) => void;
    mintImpl = () => new Promise(resolve => { releaseStrict = resolve; });
    const pendingStrict = adoptLocalBytedcliAuthorization({
      sessionDataDir: dir, sessionId: SESSION, turnId: TURN, botConfig: cfg, senderOpenId: ALICE,
      currentPolicy: () => livePolicy,
    });
    await vi.waitFor(() => expect(releaseStrict).toBeTypeOf('function'));
    livePolicy = parseTriggerUserAuthConfig({
      enabled: true, tools: ['bytedcli'], credentialSource: 'local',
      bytecloudExecution: 'read-machine-write-actor',
    });
    releaseStrict({ cloudJwt: 'strict-blocked-jwt' });
    expect(await pendingStrict).toBe('superseded');
    expect(bytedcliStrictSession(dir, SESSION)).toBe(true);
    expect(body('bytedcli')).toBeUndefined();
  });

  it('checks unionId epoch, enforces transientRefusal fence before/after mint, and passes merged renewal fence', async () => {
    const cfg = makeConfig();
    persons.set(ALICE, { appId: 'cli_bot_sec', unionId: ALICE_UNION });

    // 1. Bumping person's unionId epoch mid-mint returns superseded.
    writeSessionIdentity(dir, SESSION, {
      tool: 'bytedcli', mode: 'denied', turnId: TURN, openId: ALICE,
      message: 'botmux: unavailable\n[reason=provider_unavailable]',
    } as any, 'proven');
    let releaseEpoch!: (value: { cloudJwt: string } | null) => void;
    mintImpl = () => new Promise(resolve => { releaseEpoch = resolve; });
    const pendingEpoch = adoptLocalBytedcliAuthorization({
      sessionDataDir: dir, sessionId: SESSION, turnId: TURN, botConfig: cfg, senderOpenId: ALICE,
    });
    await vi.waitFor(() => expect(releaseEpoch).toBeTypeOf('function'));
    authEpochs.set(ALICE_UNION, 1);
    releaseEpoch({ cloudJwt: 'post-union-revoke-jwt' });
    expect(await pendingEpoch).toBe('superseded');
    expect(body('bytedcli')).not.toContain('post-union-revoke-jwt');

    // 2. transientRefusals validateBeforeWrite failing mid-mint returns superseded.
    let fenceHolds = true;
    mintImpl = async () => { throw new Error('provider outage'); };
    await publishTurnCliIdentity({
      botConfig: cfg, sessionDataDir: dir, sessionId: SESSION,
      senderOpenId: ALICE, turnId: TURN, storageModel: 'proven',
      validateBeforeWrite: () => fenceHolds,
    });
    let releaseFence!: (value: { cloudJwt: string } | null) => void;
    mintImpl = () => new Promise(resolve => { releaseFence = resolve; });
    const pendingFence = adoptLocalBytedcliAuthorization({
      sessionDataDir: dir, sessionId: SESSION, turnId: TURN, botConfig: cfg, senderOpenId: ALICE,
    });
    await vi.waitFor(() => expect(releaseFence).toBeTypeOf('function'));
    fenceHolds = false;
    releaseFence({ cloudJwt: 'fence-violated-jwt' });
    expect(await pendingFence).toBe('superseded');
    expect(body('bytedcli')).not.toContain('fence-violated-jwt');

    // 3. Successful adoption passes merged renewal fence covering original fence, openId/unionId epoch, and live policy.
    fenceHolds = true;
    let livePolicy = cfg.triggerUserAuth;
    mintImpl = null;
    minted = { cloudJwt: 'adopted-with-fence-jwt' };
    expect(await adoptLocalBytedcliAuthorization({
      sessionDataDir: dir, sessionId: SESSION, turnId: TURN, botConfig: cfg, senderOpenId: ALICE,
      currentPolicy: () => livePolicy,
    })).toBe('adopted');
    expect(trackRenewal).toHaveBeenCalledTimes(1);
    const renewalFence = trackRenewal.mock.calls.at(-1)![0].validateBeforeWrite as () => boolean;
    expect(renewalFence).toBeTypeOf('function');
    expect(renewalFence()).toBe(true);

    // Original publication fence turns false -> renewal fence returns false.
    fenceHolds = false;
    expect(renewalFence()).toBe(false);
    fenceHolds = true;
    expect(renewalFence()).toBe(true);

    // Live policy switches to platform -> renewal fence returns false.
    livePolicy = parseTriggerUserAuthConfig({ enabled: true, tools: ['bytedcli'], credentialSource: 'platform' });
    expect(renewalFence()).toBe(false);
    livePolicy = cfg.triggerUserAuth;
    expect(renewalFence()).toBe(true);

    // unionId epoch bumps -> renewal fence returns false.
    authEpochs.set(ALICE_UNION, (authEpochs.get(ALICE_UNION) ?? 0) + 1);
    expect(renewalFence()).toBe(false);
  });
});

describe('4. publishDelegated, publishMeegoOnly, publishOne, and policyStillWants fences', () => {
  it('publishDelegated enforces denialReason, recheck (fail-closed), live policy/strict broker, and merged renewal fence', async () => {
    const cfg = makeConfig({ enabled: true, tools: ['bytedcli'], credentialSource: 'local' });
    minted = { cloudJwt: 'delegated-secret-jwt' };

    // 1. Preset denialReason denies without minting even when tools includes bytedcli.
    const deniedByReason = await publishTurnCliIdentity({
      botConfig: cfg, sessionDataDir: dir, sessionId: SESSION, senderOpenId: undefined,
      turnId: 'om_del_reason', storageModel: 'proven',
      delegatedIdentity: {
        credentialOpenId: ALICE, targetOpenId: BOB, unionId: ALICE_UNION,
        tools: ['bytedcli'], dispatchRoot: 'om_r1', denialReason: 'target_access_denied',
      },
    });
    expect(deniedByReason.find(o => o.tool === 'bytedcli')?.state).toBe('needs-authorization');
    expect(body('bytedcli', 'om_del_reason')).toContain('does not allow this requester');
    expect(vi.mocked(bytedcliAuth.mintBytedcliJwts)).not.toHaveBeenCalled();

    // 2. Throwing recheck fails closed without minting.
    const deniedByThrow = await publishTurnCliIdentity({
      botConfig: cfg, sessionDataDir: dir, sessionId: SESSION, senderOpenId: undefined,
      turnId: 'om_del_throw', storageModel: 'proven',
      delegatedIdentity: {
        credentialOpenId: ALICE, targetOpenId: BOB, unionId: ALICE_UNION,
        tools: ['bytedcli'], dispatchRoot: 'om_r2',
        recheck: () => { throw new Error('store corrupt'); },
      },
    });
    expect(deniedByThrow.find(o => o.tool === 'bytedcli')?.state).toBe('needs-authorization');
    expect(body('bytedcli', 'om_del_throw')).toContain('no longer active');
    expect(vi.mocked(bytedcliAuth.mintBytedcliJwts)).not.toHaveBeenCalled();

    // 3. Recheck flipping inactive during async mint denies and never writes JWT.
    let recheckReason: string | undefined;
    let releaseRecheck!: (value: { cloudJwt: string } | null) => void;
    mintImpl = () => new Promise(resolve => { releaseRecheck = resolve; });
    const pendingRecheck = publishTurnCliIdentity({
      botConfig: cfg, sessionDataDir: dir, sessionId: SESSION, senderOpenId: undefined,
      turnId: 'om_del_mid_recheck', storageModel: 'proven',
      delegatedIdentity: {
        credentialOpenId: ALICE, targetOpenId: BOB, unionId: ALICE_UNION,
        tools: ['bytedcli'], dispatchRoot: 'om_r3',
        recheck: () => recheckReason,
      },
    });
    await vi.waitFor(() => expect(releaseRecheck).toBeTypeOf('function'));
    recheckReason = 'handoff_withdrawn';
    releaseRecheck({ cloudJwt: 'withdrawn-jwt' });
    const midRecheckOut = await pendingRecheck;
    expect(midRecheckOut.find(o => o.tool === 'bytedcli')?.state).toBe('needs-authorization');
    expect(body('bytedcli', 'om_del_mid_recheck')).toContain('no longer active');
    expect(body('bytedcli', 'om_del_mid_recheck')).not.toContain('withdrawn-jwt');

    // 4. Live policy switching to platform or strict broker mid-mint refuses write and returns off.
    let livePolicy = cfg.triggerUserAuth;
    let releasePolicy!: (value: { cloudJwt: string } | null) => void;
    mintImpl = () => new Promise(resolve => { releasePolicy = resolve; });
    const pendingPolicy = publishTurnCliIdentity({
      botConfig: cfg, currentPolicy: () => livePolicy,
      sessionDataDir: dir, sessionId: SESSION, senderOpenId: undefined,
      turnId: 'om_del_policy_flip', storageModel: 'proven',
      delegatedIdentity: {
        credentialOpenId: ALICE, targetOpenId: BOB, unionId: ALICE_UNION,
        tools: ['bytedcli'], dispatchRoot: 'om_r4',
      },
    });
    await vi.waitFor(() => expect(releasePolicy).toBeTypeOf('function'));
    livePolicy = parseTriggerUserAuthConfig({ enabled: true, tools: ['bytedcli'], credentialSource: 'platform' });
    releasePolicy({ cloudJwt: 'switched-route-jwt' });
    const policyOut = await pendingPolicy;
    expect(policyOut.find(o => o.tool === 'bytedcli')?.state).toBe('off');
    expect(body('bytedcli', 'om_del_policy_flip')).toBeUndefined();

    // 5. Successful delegated local mint passes merged renewal fence combining validateBeforeWrite and recheck.
    mintImpl = null;
    minted = { cloudJwt: 'delegated-valid-jwt' };
    let pubValid = true;
    let handoffReason: string | undefined;
    let shouldThrowRecheck = false;
    livePolicy = cfg.triggerUserAuth;
    const validOut = await publishTurnCliIdentity({
      botConfig: cfg, currentPolicy: () => livePolicy,
      sessionDataDir: dir, sessionId: SESSION, senderOpenId: undefined,
      turnId: 'om_del_renewal', storageModel: 'proven',
      validateBeforeWrite: () => pubValid,
      delegatedIdentity: {
        credentialOpenId: ALICE, targetOpenId: BOB, unionId: ALICE_UNION,
        tools: ['bytedcli'], dispatchRoot: 'om_r5',
        recheck: () => {
          if (shouldThrowRecheck) throw new Error('boom');
          return handoffReason;
        },
      },
    });
    expect(validOut.find(o => o.tool === 'bytedcli')?.state).toBe('user');
    const delegatedFence = trackRenewal.mock.calls.at(-1)![0].validateBeforeWrite as () => boolean;
    expect(delegatedFence).toBeTypeOf('function');
    expect(delegatedFence()).toBe(true);

    handoffReason = 'ended';
    expect(delegatedFence()).toBe(false);
    handoffReason = undefined;
    expect(delegatedFence()).toBe(true);

    shouldThrowRecheck = true;
    expect(delegatedFence()).toBe(false);
    shouldThrowRecheck = false;
    expect(delegatedFence()).toBe(true);

    pubValid = false;
    expect(delegatedFence()).toBe(false);
  });

  it('publishMeegoOnly enforces denialReason, recheck, taskAuthorized, and live policy/strict broker', async () => {
    const meegoCfg = makeConfig({ enabled: true, capabilities: ['meego'] });

    // 1. Delegated denialReason blocks Meego-only publication.
    const deniedReason = await publishTurnCliIdentity({
      botConfig: meegoCfg, sessionDataDir: dir, sessionId: SESSION, senderOpenId: undefined,
      turnId: 'om_meego_reason', storageModel: 'proven',
      delegatedIdentity: {
        credentialOpenId: ALICE, targetOpenId: BOB, unionId: ALICE_UNION,
        tools: ['bytedcli'], dispatchRoot: 'om_m1', denialReason: 'delegation_inactive',
      },
    });
    expect(deniedReason.find(o => o.tool === 'bytedcli')?.state).toBe('needs-authorization');
    expect(body('bytedcli', 'om_meego_reason')).toContain("BOTMUX_IDENTITY_MODE='denied'");

    // 2. Delegated recheck throwing fails closed.
    const deniedRecheck = await publishTurnCliIdentity({
      botConfig: meegoCfg, sessionDataDir: dir, sessionId: SESSION, senderOpenId: undefined,
      turnId: 'om_meego_recheck', storageModel: 'proven',
      delegatedIdentity: {
        credentialOpenId: ALICE, targetOpenId: BOB, unionId: ALICE_UNION,
        tools: ['bytedcli'], dispatchRoot: 'om_m2',
        recheck: () => { throw new Error('recheck error'); },
      },
    });
    expect(deniedRecheck.find(o => o.tool === 'bytedcli')?.state).toBe('needs-authorization');
    expect(body('bytedcli', 'om_meego_recheck')).toContain('no longer active');

    // 3. Delegated taskAuthorized returning false or rejecting fails closed.
    const deniedTask = await publishTurnCliIdentity({
      botConfig: meegoCfg, sessionDataDir: dir, sessionId: SESSION, senderOpenId: undefined,
      turnId: 'om_meego_task', storageModel: 'proven',
      delegatedIdentity: {
        credentialOpenId: ALICE, targetOpenId: BOB, unionId: ALICE_UNION,
        tools: ['bytedcli'], dispatchRoot: 'om_m3',
        taskAuthorized: async () => false,
      },
    });
    expect(deniedTask.find(o => o.tool === 'bytedcli')?.state).toBe('needs-authorization');
    expect(body('bytedcli', 'om_meego_task')).toContain("BOTMUX_IDENTITY_MODE='denied'");

    // 4. Live policy turning off meego while taskAuthorized awaits refuses write cleanly.
    let livePolicy = meegoCfg.triggerUserAuth;
    let releaseTask!: (allowed: boolean) => void;
    const pendingMeego = publishTurnCliIdentity({
      botConfig: meegoCfg, currentPolicy: () => livePolicy,
      sessionDataDir: dir, sessionId: SESSION, senderOpenId: undefined,
      turnId: 'om_meego_policy_off', storageModel: 'proven',
      delegatedIdentity: {
        credentialOpenId: ALICE, targetOpenId: BOB, unionId: ALICE_UNION,
        tools: ['bytedcli'], dispatchRoot: 'om_m4',
        taskAuthorized: () => new Promise<boolean>(resolve => { releaseTask = resolve; }),
      },
    });
    await vi.waitFor(() => expect(releaseTask).toBeTypeOf('function'));
    livePolicy = parseTriggerUserAuthConfig({ enabled: false });
    releaseTask(true);
    const meegoOffOut = await pendingMeego;
    expect(meegoOffOut.find(o => o.tool === 'bytedcli')?.state).toBe('off');
    expect(body('bytedcli', 'om_meego_policy_off')).toBeUndefined();

    // 5. Strict broker enabled while delegated Meego-only taskAuthorized awaits returns off without writing.
    let liveStrictMeego = meegoCfg.triggerUserAuth;
    let releaseStrictMeego!: (allowed: boolean) => void;
    const pendingStrictMeego = publishTurnCliIdentity({
      botConfig: meegoCfg,
      currentPolicy: () => liveStrictMeego,
      sessionDataDir: dir, sessionId: SESSION, senderOpenId: undefined,
      turnId: 'om_meego_strict', storageModel: 'proven',
      delegatedIdentity: {
        credentialOpenId: ALICE, targetOpenId: BOB, unionId: ALICE_UNION,
        tools: ['bytedcli'], dispatchRoot: 'om_m5',
        taskAuthorized: () => new Promise<boolean>(resolve => { releaseStrictMeego = resolve; }),
      },
    });
    await vi.waitFor(() => expect(releaseStrictMeego).toBeTypeOf('function'));
    liveStrictMeego = parseTriggerUserAuthConfig({
      enabled: true, capabilities: ['bytecloud', 'meego'], bytecloudExecution: 'read-machine-write-actor',
    });
    releaseStrictMeego(true);
    const strictMeegoOut = await pendingStrictMeego;
    expect(strictMeegoOut.find(o => o.tool === 'bytedcli')?.state).toBe('off');
    expect(body('bytedcli', 'om_meego_strict')).toBeUndefined();
  });

  it('publishOne rejects write cleanly on live strict broker, throwing currentPolicy, or disabled allowOwnerActor', async () => {
    const cfg = makeConfig({ enabled: true, tools: ['bytedcli'], credentialSource: 'local', allowOwnerActor: true });

    // 1. Live currentPolicy throwing mid-mint returns off cleanly (never writes provider_unavailable denial).
    let shouldThrow = false;
    let releaseThrow!: (value: { cloudJwt: string } | null) => void;
    mintImpl = () => new Promise(resolve => { releaseThrow = resolve; });
    const pendingThrow = publishTurnCliIdentity({
      botConfig: cfg,
      currentPolicy: () => {
        if (shouldThrow) throw new Error('registry gone');
        return cfg.triggerUserAuth;
      },
      sessionDataDir: dir, sessionId: SESSION, senderOpenId: ALICE,
      turnId: 'om_one_throw', storageModel: 'proven',
    });
    await vi.waitFor(() => expect(releaseThrow).toBeTypeOf('function'));
    shouldThrow = true;
    releaseThrow({ cloudJwt: 'should-not-land' });
    const throwOut = await pendingThrow;
    expect(throwOut.find(o => o.tool === 'bytedcli')?.state).toBe('off');
    expect(body('bytedcli', 'om_one_throw')).toBeUndefined();
    expect(trackRenewal).not.toHaveBeenCalled();

    // 2. Owner-actor turn whose allowOwnerActor flips false mid-mint refuses write cleanly.
    let liveOwnerPolicy = cfg.triggerUserAuth;
    let releaseOwner!: (value: { cloudJwt: string } | null) => void;
    mintImpl = () => new Promise(resolve => { releaseOwner = resolve; });
    const pendingOwner = publishTurnCliIdentity({
      botConfig: cfg, currentPolicy: () => liveOwnerPolicy,
      sessionDataDir: dir, sessionId: SESSION, senderOpenId: ALICE,
      turnId: 'trg_owner_mid_disable', storageModel: 'proven',
    });
    await vi.waitFor(() => expect(releaseOwner).toBeTypeOf('function'));
    liveOwnerPolicy = parseTriggerUserAuthConfig({
      enabled: true, tools: ['bytedcli'], credentialSource: 'local', allowOwnerActor: false,
    });
    releaseOwner({ cloudJwt: 'owner-revoked-jwt' });
    const ownerOut = await pendingOwner;
    expect(ownerOut.find(o => o.tool === 'bytedcli')?.state).toBe('off');
    expect(body('bytedcli', 'trg_owner_mid_disable')).toBeUndefined();

    // 3. Strict broker turning on mid-mint returns off cleanly without logging/queuing provider_unavailable.
    let liveStrict = cfg.triggerUserAuth;
    let releaseStrict!: (value: { cloudJwt: string } | null) => void;
    mintImpl = () => new Promise(resolve => { releaseStrict = resolve; });
    const pendingStrict = publishTurnCliIdentity({
      botConfig: cfg, currentPolicy: () => liveStrict,
      sessionDataDir: dir, sessionId: SESSION, senderOpenId: ALICE,
      turnId: 'om_one_strict', storageModel: 'proven',
    });
    await vi.waitFor(() => expect(releaseStrict).toBeTypeOf('function'));
    liveStrict = parseTriggerUserAuthConfig({
      enabled: true, tools: ['bytedcli'], credentialSource: 'local',
      bytecloudExecution: 'read-machine-write-actor',
    });
    releaseStrict({ cloudJwt: 'strict-late-jwt' });
    const strictOut = await pendingStrict;
    expect(strictOut.find(o => o.tool === 'bytedcli')?.state).toBe('off');
    expect(body('bytedcli', 'om_one_strict')).toBeUndefined();
    expect(trackRenewal).not.toHaveBeenCalled();
  });

  it('policyStillWants stops trg_owner_* transient retries immediately when allowOwnerActor is turned off', async () => {
    const ownerTurn = 'trg_owner_transient_1';
    const enabledOwnerPolicy = parseTriggerUserAuthConfig({
      enabled: true, tools: ['bytedcli'], credentialSource: 'local', allowOwnerActor: true,
    });
    const disabledOwnerPolicy = parseTriggerUserAuthConfig({
      enabled: true, tools: ['bytedcli'], credentialSource: 'local', allowOwnerActor: false,
    });
    const cfg = makeConfig({ enabled: true, tools: ['bytedcli'], credentialSource: 'local', allowOwnerActor: true });

    let livePolicy = enabledOwnerPolicy;
    mintImpl = async () => { throw new Error('transient local outage'); };
    const startOut = await publishTurnCliIdentity({
      botConfig: cfg, currentPolicy: () => livePolicy,
      sessionDataDir: dir, sessionId: SESSION, senderOpenId: ALICE,
      turnId: ownerTurn, storageModel: 'proven',
    });
    expect(startOut.find(o => o.tool === 'bytedcli')?.state).toBe('unavailable');
    expect(body('bytedcli', ownerTurn)).toContain('[reason=provider_unavailable]');
    const callsAfterStart = vi.mocked(bytedcliAuth.mintBytedcliJwts).mock.calls.length;

    // Operator disables allowOwnerActor mid-turn; retry MUST stop immediately without minting.
    livePolicy = disabledOwnerPolicy;
    mintImpl = null;
    minted = { cloudJwt: 'owner-should-not-recover' };
    await retryTransientTurnIdentity({
      sessionDataDir: dir, sessionId: SESSION, turnId: ownerTurn,
      tool: 'bytedcli', botConfig: cfg, currentPolicy: () => livePolicy, force: true,
    });
    expect(vi.mocked(bytedcliAuth.mintBytedcliJwts).mock.calls.length).toBe(callsAfterStart);
    expect(body('bytedcli', ownerTurn)).toContain('[reason=provider_unavailable]');
    expect(body('bytedcli', ownerTurn)).not.toContain('owner-should-not-recover');
    expect(TRANSIENT_REFUSAL_RETRY_INTERVAL_MS).toBeGreaterThan(0);

    // Even if allowOwnerActor is toggled back on later, the dropped retry entry stays gone.
    livePolicy = enabledOwnerPolicy;
    await retryTransientTurnIdentity({
      sessionDataDir: dir, sessionId: SESSION, turnId: ownerTurn,
      tool: 'bytedcli', botConfig: cfg, currentPolicy: () => livePolicy, force: true,
    });
    expect(vi.mocked(bytedcliAuth.mintBytedcliJwts).mock.calls.length).toBe(callsAfterStart);
    expect(body('bytedcli', ownerTurn)).not.toContain('owner-should-not-recover');
  });
});
