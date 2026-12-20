import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../src/config.js';
import { forgetProvenIdentityContent } from '../src/core/cli-identity.js';
import { hostedTurnProvenance } from '../src/core/hosted-turn-provenance.js';
import { __setPlatformCredentialDepsForTest } from '../src/core/platform-credential-source.js';
import { writeProvenPlatformLarkIdentity } from '../src/core/platform-lark-identity-renewal.js';
import { refreshPlatformLarkGrant } from '../src/core/platform-lark-identity-renewal.js';
import type { BotConfig } from '../src/bot-registry.js';
import type { LarkCliIdentity } from '../src/core/cli-identity.js';
import type { CredentialGrantResult } from '../src/platform/credential-grant-client.js';
import { parseTriggerUserAuthConfig } from '../src/services/trigger-user-auth.js';

const SESSION = 's-lark-multi-binding';
const TURN = 'om_lark_multi_binding';
const APP = 'cli_lark_multi';
const SENDER = 'ou_lark_multi';
const UNION = 'on_lark_multi';
const PRIMARY = 'https://platform-primary.example.test';
const HOSTED = 'https://platform-hosted.example.test';
const KEY_A = JSON.stringify([PRIMARY, 'm-primary']);
const KEY_B = JSON.stringify([HOSTED, 'm-hosted']);

function grant(token: string, expiresAt: number): CredentialGrantResult {
  return {
    ok: true,
    value: {
      tool: 'lark-cli', unionId: UNION, expiresAt,
      variables: { LARKSUITE_CLI_APP_ID: 'cli_issuer', LARKSUITE_CLI_USER_ACCESS_TOKEN: token },
    },
  };
}

describe('platform Lark renewal on a non-primary hosted binding (#5299)', () => {
  let dataDir: string;
  let oldDataDir: string;
  let now: number;
  let call = 0;
  let resolveTurnSpy: ReturnType<typeof vi.spyOn>;

  const botConfig = {
    larkAppId: APP,
    larkToolBinding: false,
    larkTransport: { mode: 'hosted', platformUrl: HOSTED },
    triggerUserAuth: parseTriggerUserAuthConfig({ enabled: true, tools: ['lark-cli'], credentialSource: 'platform' }),
  } as unknown as BotConfig;

  beforeEach(() => {
    oldDataDir = config.session.dataDir;
    dataDir = config.session.dataDir = mkdtempSync(join(tmpdir(), 'lark-multi-binding-'));
    now = Date.now();
    call = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    __setPlatformCredentialDepsForTest({
      readBinding: (platformUrl?: string) => {
        if (platformUrl === undefined) return { platformUrl: PRIMARY, machineToken: 'mt-a', machineId: 'm-primary' };
        if (platformUrl === HOSTED) return { platformUrl: HOSTED, machineToken: 'mt-b', machineId: 'm-hosted' };
        return null;
      },
      resolveUnionId: async () => UNION,
      requestGrant: vi.fn(async () => {
        call += 1;
        return grant(`token-${call}`, now + 3_600_000);
      }),
    });
    // The renewal re-resolves through the hosted turn gate; the publication is
    // already established, so a truthy source is enough for this seam test.
    resolveTurnSpy = vi.spyOn(hostedTurnProvenance, 'resolveTurn').mockReturnValue({} as never);
  });

  afterEach(() => {
    resolveTurnSpy.mockRestore();
    __setPlatformCredentialDepsForTest(null);
    vi.restoreAllMocks();
    forgetProvenIdentityContent(dataDir, SESSION);
    config.session.dataDir = oldDataDir;
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('renews instead of reporting superseded when the primary binding differs', async () => {
    const identity: LarkCliIdentity = {
      tool: 'lark-cli', appId: 'cli_issuer', userAccessToken: 'token-0', turnId: TURN, openId: SENDER,
    } as LarkCliIdentity;
    writeProvenPlatformLarkIdentity(
      { sessionDataDir: dataDir, sessionId: SESSION, turnId: TURN, senderOpenId: SENDER, botConfig },
      identity,
      { unionId: UNION, bindingKey: KEY_B, expiresAt: now + 3_600_000 },
    );

    // Advance past the stored expiry so a real renewal grant is requested.
    now += 3_600_000 + 1000;
    const result = await refreshPlatformLarkGrant({
      sessionDataDir: dataDir, sessionId: SESSION, turnId: TURN, speakerOpenId: SENDER,
      currentPolicy: () => botConfig.triggerUserAuth, executionStillCurrent: () => true, waitMs: 5000,
    });
    expect(result).toBe('ready');
    expect(KEY_A).not.toBe(KEY_B);
  });
});
