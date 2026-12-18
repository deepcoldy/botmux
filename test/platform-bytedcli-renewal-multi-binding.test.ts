/**
 * Regression for #5299: the platform ByteCloud publication fence compares the
 * freshly read binding key against the URL-level key stored on the entry. A
 * hosted bot bound to a non-primary platform must not be judged superseded
 * just because the primary binding differs.
 */
import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recordPerson } from '../src/services/person-directory.js';
import { hostedTurnProvenance } from '../src/core/hosted-turn-provenance.js';
import { __setPlatformCredentialDepsForTest } from '../src/core/platform-credential-source.js';
import { refreshExpiredPlatformBytedcli, publishTurnCliIdentity } from '../src/core/turn-cli-identity.js';
import { forgetProvenIdentityContent } from '../src/core/cli-identity.js';
import type { BotConfig } from '../src/bot-registry.js';
import type { CredentialGrantResult } from '../src/platform/credential-grant-client.js';
import { parseTriggerUserAuthConfig } from '../src/services/trigger-user-auth.js';

vi.mock('../src/utils/user-token.js', () => ({
  resolveUserTokenWithScopes: vi.fn(async () => null),
  resolveUserToken: vi.fn(async () => null),
  lookupAuthorizedUserName: vi.fn(() => undefined),
  isUsableOpenId: (openId: unknown) => typeof openId === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(openId),
}));
vi.mock('../src/services/bytedcli-auth.js', () => ({
  renewBytedcliJwts: vi.fn(async () => null),
  mintBytedcliJwts: vi.fn(async () => null),
  beginBytedcliLogin: vi.fn(async () => ({ authUrl: 'https://cloud.example.test/login', completeToken: 'tok' })),
  bytedcliHomeFor: (openId: string) => join(dir, 'bytedcli-home', openId),
  bytedcliLoginFingerprint: () => undefined,
  bytedcliAccountBindingFingerprint: () => undefined,
  parseEnvelope: () => null,
  serializedCredentialWork: async (_openId: string, run: () => Promise<unknown>) => run(),
}));
vi.mock('../src/services/lark-cli-auth.js', () => ({
  resolveLarkCliHomeForTurn: vi.fn(async () => null),
  pendingLarkCliChallenge: vi.fn(() => null),
  beginLarkCliLogin: vi.fn(async () => ({ authUrl: 'https://example.test/login' })),
}));

const SESSION = 's-bytedcli-multi-binding';
const TURN = 'om_bytedcli_multi_binding';
const APP = 'cli_bytedcli_multi';
const SENDER = 'ou_bytedcli_multi';
const UNION = 'on_bytedcli_multi';
const PRIMARY = 'https://platform-primary.example.test';
const HOSTED = 'https://platform-hosted.example.test';

let dir: string;
let now: number;
let call = 0;
let resolveTurnSpy: ReturnType<typeof vi.spyOn>;

function jwt(expInSec: number): string {
  const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  return `${part({ alg: 'RS256' })}.${part({ region: 'cn', exp: Math.floor(now / 1000) + expInSec })}.sig`;
}

function grant(): CredentialGrantResult {
  call += 1;
  return {
    ok: true,
    value: {
      tool: 'bytedcli', unionId: UNION, expiresAt: now + 3_600_000,
      variables: { BYTEDCLI_USER_CLOUD_JWT: jwt(7200) },
    },
  };
}

const botConfig = {
  larkAppId: APP,
  larkAppSecret: 'secret',
  brand: 'feishu' as const,
  larkTransport: { mode: 'hosted', platformUrl: HOSTED },
  triggerUserAuth: parseTriggerUserAuthConfig({ enabled: true, tools: ['bytedcli'], credentialSource: 'platform' }),
} as unknown as BotConfig;

describe('platform ByteCloud renewal fence on a non-primary hosted binding (#5299)', () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bytedcli-multi-binding-'));
    now = Date.now();
    call = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    recordPerson(APP, SENDER, UNION);
    __setPlatformCredentialDepsForTest({
      readBinding: (platformUrl?: string) => {
        if (platformUrl === undefined) return { platformUrl: PRIMARY, machineToken: 'mt-a', machineId: 'm-primary' };
        if (platformUrl === HOSTED) return { platformUrl: HOSTED, machineToken: 'mt-b', machineId: 'm-hosted' };
        return null;
      },
      resolveUnionId: async () => UNION,
      requestGrant: vi.fn(async () => grant()),
    });
    resolveTurnSpy = vi.spyOn(hostedTurnProvenance, 'resolveTurn').mockReturnValue({} as never);
  });

  afterEach(() => {
    resolveTurnSpy.mockRestore();
    __setPlatformCredentialDepsForTest(null);
    vi.restoreAllMocks();
    forgetProvenIdentityContent(dir, SESSION);
    rmSync(dir, { recursive: true, force: true });
  });

  it('does not mark the publication superseded when only the primary binding differs', async () => {
    const outcomes = await publishTurnCliIdentity({
      botConfig, sessionDataDir: dir, sessionId: SESSION, senderOpenId: SENDER, turnId: TURN,
      storageModel: 'proven', tools: ['bytedcli'],
    });
    expect(outcomes.find(o => o.tool === 'bytedcli')?.state).toBe('user');

    // The platform grant deadline is one hour; move past it so renewal runs.
    now += 3_600_000 + 1000;
    const result = await refreshExpiredPlatformBytedcli({
      sessionDataDir: dir, sessionId: SESSION, turnId: TURN, speakerOpenId: SENDER,
      currentPolicy: () => botConfig.triggerUserAuth, executionStillCurrent: () => true, waitMs: 5000,
    });
    expect(result).toBe('ready');
  });
});
