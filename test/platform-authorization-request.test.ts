/**
 * askPlatformToAuthorize: which tools one card covers, how the platform's
 * answer maps, and that bursts of refusals send one request.
 *
 * Run:  npx vitest run --project unit test/platform-authorization-request.test.ts
 */
import { readFileSync } from 'node:fs';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  askPlatformToAuthorize,
  platformAuthorizationReplyAnchorFor,
  __resetPlatformAuthorizationRequestForTest,
} from '../src/core/platform-authorization-request.js';
import { LINK_RESEND_MS } from '../src/core/provider-auth-request.js';
import { __resetPlatformScopeFallbackForTest, activePlatformScopeFallbacks } from '../src/core/lark-scope-fallback.js';
import { bumpCliAuthEpoch } from '../src/services/cli-auth-epoch.js';
import type { CredentialRequest, CredentialRequestResult } from '../src/platform/credential-request-client.js';
import type { TriggerUserAuthCredentialSourceConfig } from '../src/services/trigger-user-auth.js';
import { hostedTurnProvenance } from '../src/core/hosted-turn-provenance.js';
import { issueHostedTurnProofForTest } from './helpers/hosted-turn-proof.js';
import { hostedTurnGrantSourceFromIngressRef } from '../src/core/platform-credential-source.js';

const turnGolden = JSON.parse(readFileSync(new URL('./fixtures/hosted-turn-proof-golden.json', import.meta.url), 'utf8')) as {
  iat: number;
  payloadJson: string;
  token: string;
};
const turnClaims = JSON.parse(turnGolden.payloadJson) as Record<string, unknown>;

const bot = (capabilities: string[], credentialSource?: TriggerUserAuthCredentialSourceConfig) => ({
  larkAppId: 'cli_bot',
  triggerUserAuth: { enabled: true, capabilities, credentialSource },
}) as any;

function setup(results: CredentialRequestResult[] = [{ ok: true, status: 'sent', deduped: false }]) {
  const requests: CredentialRequest[] = [];
  let at = 1_000_000;
  const deps = {
    request: vi.fn(async (req: CredentialRequest) => { requests.push(req); return results.length > 1 ? results.shift()! : results[0]!; }),
    unionIdFor: vi.fn(async () => 'on_alice' as string | null),
    now: () => at,
  };
  return { requests, deps, advance: (ms: number) => { at += ms; } };
}

beforeEach(() => {
  __resetPlatformAuthorizationRequestForTest();
  __resetPlatformScopeFallbackForTest();
});

describe('platformAuthorizationReplyAnchorFor', () => {
  it('uses the requested speaker turn, not the mutable latest reply target', () => {
    const ds = {
      scope: 'chat', chatId: 'oc_group',
      currentReplyTarget: { turnId: 'om_a', rootMessageId: 'om_root_a', updatedAt: '2026-01-01T00:00:00Z' },
      session: {
        rootMessageId: 'om_seed',
        currentReplyTarget: { turnId: 'om_a', rootMessageId: 'om_root_a', updatedAt: '2026-01-01T00:00:00Z' },
        turnReplyContexts: {
          om_a: { target: { mode: 'plain', chatId: 'oc_group' }, sourceMessageId: 'om_a', inThread: false },
          om_b: { target: { mode: 'thread', rootMessageId: 'om_root_b' }, sourceMessageId: 'om_b' },
        },
      },
    } as any;
    expect(platformAuthorizationReplyAnchorFor(ds, 'om_b')).toEqual({
      replyToMessageId: 'om_b', rootMessageId: 'om_root_b', replyInThread: true,
    });
    expect(platformAuthorizationReplyAnchorFor(ds, 'om_a')).toEqual({
      replyToMessageId: 'om_a', replyInThread: false,
    });
    expect(platformAuthorizationReplyAnchorFor(ds, 'trg_synthetic')).toBeUndefined();
  });
});

describe('askPlatformToAuthorize', () => {
  it('asks for every platform-backed governed tool, not only the refused one', async () => {
    const { requests, deps } = setup();
    await askPlatformToAuthorize({ botConfig: bot(['lark-user', 'bytecloud', 'meego']), openId: 'ou_a' }, deps);
    expect(requests).toEqual([{ unionId: 'on_alice', appId: 'cli_bot', tools: ['lark-cli', 'bytedcli'] }]);
  });

  it('leaves out a tool whose capability is off, and passes Lark scopes through', async () => {
    const { requests, deps } = setup();
    await askPlatformToAuthorize({
      botConfig: bot(['lark-user']), openId: 'ou_a', scopes: ['b:x', 'a:y', 'a:y'],
    }, deps);
    expect(requests[0]).toMatchObject({ tools: ['lark-cli'], scopes: ['a:y', 'b:x'] });
  });

  it('sends only the platform-backed capability and only attaches scopes to Lark', async () => {
    const { requests, deps } = setup();
    const capabilities = ['lark-user', 'bytecloud', 'meego'];
    await askPlatformToAuthorize({
      botConfig: bot(capabilities, { 'lark-user': 'local', bytecloud: 'platform' }),
      openId: 'ou_a', scopes: ['local-app:read'],
    }, deps);
    await askPlatformToAuthorize({
      botConfig: bot(capabilities, { 'lark-user': 'platform', bytecloud: 'local' }),
      openId: 'ou_a', scopes: ['lark:read'],
    }, deps);
    expect(requests).toEqual([
      { unionId: 'on_alice', appId: 'cli_bot', tools: ['bytedcli'] },
      { unionId: 'on_alice', appId: 'cli_bot', tools: ['lark-cli'], scopes: ['lark:read'] },
    ]);
  });

  it('does not reuse a recent card requested before the effective tool set changed', async () => {
    const { requests, deps } = setup();
    const capabilities = ['lark-user', 'bytecloud'];
    const ask = (credentialSource: TriggerUserAuthCredentialSourceConfig) =>
      askPlatformToAuthorize({ botConfig: bot(capabilities, credentialSource), openId: 'ou_a' }, deps);
    expect(await ask({ 'lark-user': 'local', bytecloud: 'platform' })).toEqual({ kind: 'sent', deduped: false });
    expect(await ask({ 'lark-user': 'platform', bytecloud: 'local' })).toEqual({ kind: 'sent', deduped: false });
    expect(requests.map(req => req.tools)).toEqual([['bytedcli'], ['lark-cli']]);
    expect(await ask({ default: 'platform', bytecloud: 'local' })).toEqual({ kind: 'sent', deduped: true });

    expect(await ask({ default: 'local' })).toEqual({ kind: 'unavailable' });
    expect(requests).toHaveLength(2);
  });

  it('uses a union id it was given instead of looking the open id up', async () => {
    const { requests, deps } = setup();
    await askPlatformToAuthorize({ botConfig: bot(['lark-user']), unionId: 'on_given' }, deps);
    expect(deps.unionIdFor).not.toHaveBeenCalled();
    expect(requests[0]!.unionId).toBe('on_given');
  });

  it('stops before sending when the authorization context changes during the union ID lookup', async () => {
    const { requests, deps } = setup();
    let current = true;
    deps.unionIdFor.mockImplementation(async () => { current = false; return 'on_alice'; });
    const result = await askPlatformToAuthorize({
      botConfig: bot(['lark-user']), openId: 'ou_a', isCurrent: () => current,
    }, deps);
    expect(result).toEqual({ kind: 'unavailable', guardRefused: true });
    expect(requests).toEqual([]);
  });

  it('does not send the old tool set if ByteCloud becomes local during the union ID lookup', async () => {
    const { requests, deps } = setup();
    const source: Exclude<TriggerUserAuthCredentialSourceConfig, string> = { 'lark-user': 'platform', bytecloud: 'platform' };
    deps.unionIdFor.mockImplementation(async () => { source.bytecloud = 'local'; return 'on_alice'; });
    const args = { botConfig: bot(['lark-user', 'bytecloud'], source), openId: 'ou_a', scopes: ['lark:read'] };
    expect(await askPlatformToAuthorize(args, deps)).toEqual({ kind: 'unavailable' });
    expect(requests).toEqual([]);
    expect(await askPlatformToAuthorize(args, deps)).toEqual({ kind: 'sent', deduped: false });
    expect(requests).toEqual([{ appId: 'cli_bot', unionId: 'on_alice', tools: ['lark-cli'], scopes: ['lark:read'] }]);
  });

  it('a lookup that never answers gives up after 15 s and does not block later requests', async () => {
    vi.useFakeTimers();
    try {
      const { requests, deps } = setup();
      deps.unionIdFor.mockReturnValueOnce(new Promise<string | null>(() => {}));
      const first = askPlatformToAuthorize({ botConfig: bot(['lark-user']), openId: 'ou_a' }, deps);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await first).toEqual({ kind: 'unavailable' });
      expect(await askPlatformToAuthorize({ botConfig: bot(['lark-user']), openId: 'ou_a' }, deps)).toEqual({ kind: 'sent', deduped: false });
      expect(requests).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });

  it('is unavailable, and sends nothing, when the union id cannot be resolved', async () => {
    const { requests, deps } = setup();
    deps.unionIdFor.mockResolvedValue(null);
    const r = await askPlatformToAuthorize({ botConfig: bot(['lark-user']), openId: 'ou_a' }, deps);
    expect(r).toEqual({ kind: 'unavailable' });
    expect(requests).toHaveLength(0);
  });

  it('remembers an undeliverable or capped answer for the resend interval and marks the repeat', async () => {
    const { requests, deps, advance } = setup([{ ok: true, status: 'undeliverable', detail: 'x' }]);
    const ask = () => askPlatformToAuthorize({ botConfig: bot(['lark-user']), openId: 'ou_a' }, deps);
    expect(await ask()).toEqual({ kind: 'undeliverable' });
    for (let i = 0; i < 4; i++) expect(await ask()).toEqual({ kind: 'undeliverable', repeat: true });
    expect(requests).toHaveLength(1);
    advance(LINK_RESEND_MS + 1);
    expect(await ask()).toEqual({ kind: 'undeliverable' });
    expect(requests).toHaveLength(2);
  });

  it.each([
    [{ ok: true, status: 'sent', deduped: false }, { kind: 'sent', deduped: false }],
    [{ ok: true, status: 'sent', deduped: true }, { kind: 'sent', deduped: true }],
    [{ ok: true, status: 'ready' }, { kind: 'ready' }],
    [{ ok: true, status: 'undeliverable', detail: 'feishu code=230013' }, { kind: 'undeliverable' }],
    [{ ok: false, reason: 'not_deployed' }, { kind: 'legacy' }],
    [{ ok: false, reason: 'request_cap' }, { kind: 'request_cap' }],
    [{ ok: false, reason: 'unbound' }, { kind: 'unavailable' }],
    [{ ok: false, reason: 'failed', detail: 'http 503 store_unavailable' }, { kind: 'unavailable' }],
  ] as Array<[CredentialRequestResult, unknown]>)('maps %j', async (answer, expected) => {
    const { deps } = setup([answer]);
    expect(await askPlatformToAuthorize({ botConfig: bot(['lark-user']), openId: 'ou_a' }, deps)).toEqual(expected);
  });

  it('retries only the non-Lark tools after an atomic disabled-scope rejection', async () => {
    const { requests, deps } = setup([
      { ok: false, reason: 'scope_not_enabled', notEnabledScopes: ['im:message.group_msg:get_as_user'] },
      { ok: true, status: 'sent', deduped: false },
    ]);
    const result = await askPlatformToAuthorize({
      botConfig: bot(['lark-user', 'bytecloud']), openId: 'ou_a',
      scopes: ['im:message.group_msg:get_as_user'], isCurrent: () => true,
    }, deps);
    expect(result).toEqual({
      kind: 'scope_not_enabled',
      notEnabledScopes: ['im:message.group_msg:get_as_user'],
      otherToolsResult: { kind: 'sent', deduped: false },
    });
    expect(requests).toEqual([
      { unionId: 'on_alice', appId: 'cli_bot', tools: ['lark-cli', 'bytedcli'], scopes: ['im:message.group_msg:get_as_user'] },
      { unionId: 'on_alice', appId: 'cli_bot', tools: ['bytedcli'] },
    ]);
  });

  it('does not dispatch the remaining tools after the caller becomes stale', async () => {
    const { requests, deps } = setup([
      { ok: false, reason: 'scope_not_enabled', notEnabledScopes: ['docx:document:readonly'] },
    ]);
    let current = true;
    deps.request.mockImplementation(async req => {
      requests.push(req);
      current = false;
      return { ok: false, reason: 'scope_not_enabled', notEnabledScopes: ['docx:document:readonly'] };
    });
    expect(await askPlatformToAuthorize({
      botConfig: bot(['lark-user', 'bytecloud']), openId: 'ou_a', scopes: ['docx:document:readonly'], isCurrent: () => current,
    }, deps)).toEqual({ kind: 'unavailable', guardRefused: true });
    expect(requests).toHaveLength(1);
  });

  it('rechecks the caller after the non-Lark follow-up finishes', async () => {
    const { requests, deps } = setup([
      { ok: false, reason: 'scope_not_enabled', notEnabledScopes: ['docx:document:readonly'] },
      { ok: true, status: 'sent', deduped: false },
    ]);
    let current = true;
    deps.request.mockImplementation(async req => {
      requests.push(req);
      if (requests.length === 2) current = false;
      return requests.length === 1
        ? { ok: false, reason: 'scope_not_enabled', notEnabledScopes: ['docx:document:readonly'] }
        : { ok: true, status: 'sent', deduped: false };
    });
    expect(await askPlatformToAuthorize({
      botConfig: bot(['lark-user', 'bytecloud']), openId: 'ou_a', scopes: ['docx:document:readonly'], isCurrent: () => current,
    }, deps)).toEqual({ kind: 'unavailable', guardRefused: true });
    expect(requests).toHaveLength(2);
  });

  it('does not write fallback memory when person epochs advance during the non-Lark follow-up', async () => {
    const { requests, deps } = setup([
      { ok: false, reason: 'scope_not_enabled', notEnabledScopes: ['docx:document:readonly'] },
      { ok: true, status: 'sent', deduped: false },
    ]);
    deps.request.mockImplementation(async req => {
      requests.push(req);
      if (requests.length === 2) {
        bumpCliAuthEpoch('ou_a');
        bumpCliAuthEpoch('on_alice');
      }
      return requests.length === 1
        ? { ok: false, reason: 'scope_not_enabled', notEnabledScopes: ['docx:document:readonly'] }
        : { ok: true, status: 'sent', deduped: false };
    });
    expect(await askPlatformToAuthorize({
      botConfig: bot(['lark-user', 'bytecloud']), openId: 'ou_a', scopes: ['docx:document:readonly'], isCurrent: () => true,
    }, deps)).toEqual({ kind: 'unavailable', guardRefused: true });
    expect(activePlatformScopeFallbacks({
      platformUrl: 'https://platform.example.test', appId: 'cli_bot', openId: 'ou_a', unionId: 'on_alice',
    })).toEqual([]);
  });

  it('does not record or return a scope refusal after the platform binding changes', async () => {
    const platform = await import('../src/core/platform-credential-source.js');
    const binding = vi.spyOn(platform, 'activePlatformCredentialBindingKey')
      .mockReturnValueOnce('binding-before').mockReturnValue('binding-after');
    try {
      const { requests, deps } = setup([
        { ok: false, reason: 'scope_not_enabled', notEnabledScopes: ['docx:document:readonly'] },
      ]);
      expect(await askPlatformToAuthorize({
        botConfig: bot(['lark-user']), openId: 'ou_a', scopes: ['docx:document:readonly'], isCurrent: () => true,
      }, deps)).toEqual({ kind: 'unavailable', guardRefused: true });
      expect(requests).toHaveLength(1);
    } finally { binding.mockRestore(); }
  });

  it.each([
    [{ botConfig: bot(['bytecloud']), openId: 'ou_a', scopes: ['docx:document:readonly'] }, 'non-Lark-only request'],
    [{ botConfig: bot(['lark-user']), openId: 'ou_a' }, 'Lark request without scopes'],
  ])('does not recurse or fall back for a scope refusal outside scoped Lark: %s', async (args, _label) => {
    const { requests, deps } = setup([
      { ok: false, reason: 'scope_not_enabled', notEnabledScopes: ['docx:document:readonly'] },
    ]);
    expect(await askPlatformToAuthorize(args, deps)).toEqual({ kind: 'unavailable' });
    expect(requests).toHaveLength(1);
  });

  it('does not cache a disabled-scope answer as a recent card or outage', async () => {
    const { requests, deps } = setup([
      { ok: false, reason: 'scope_not_enabled', notEnabledScopes: ['docx:document:readonly'] },
      { ok: true, status: 'ready' },
    ]);
    const ask = () => askPlatformToAuthorize({
      botConfig: bot(['lark-user']), openId: 'ou_a', scopes: ['docx:document:readonly'],
    }, deps);
    expect(await ask()).toEqual({ kind: 'scope_not_enabled', notEnabledScopes: ['docx:document:readonly'] });
    expect(await ask()).toEqual({ kind: 'ready' });
    expect(requests).toHaveLength(2);
  });

  it('coalesces a burst of refusals into one request', async () => {
    const { requests, deps } = setup();
    const ask = () => askPlatformToAuthorize({ botConfig: bot(['lark-user']), openId: 'ou_a' }, deps);
    const [a, b, c] = await Promise.all([ask(), ask(), ask()]);
    expect(requests).toHaveLength(1);
    expect(a).toEqual({ kind: 'sent', deduped: false });
    expect(b).toEqual({ kind: 'sent', deduped: true });
    expect(c).toEqual({ kind: 'sent', deduped: true });
  });

  it('does not repeat a sent request within the resend interval, and asks again after it', async () => {
    const { requests, deps, advance } = setup();
    const ask = () => askPlatformToAuthorize({ botConfig: bot(['lark-user']), openId: 'ou_a' }, deps);
    await ask();
    advance(LINK_RESEND_MS - 1);
    expect(await ask()).toEqual({ kind: 'sent', deduped: true });
    expect(requests).toHaveLength(1);
    advance(2);
    await ask();
    expect(requests).toHaveLength(2);
  });

  it('a sent card does not pin a later authorization retry after the resend window', async () => {
    const { requests, deps, advance } = setup([
      { ok: true, status: 'sent', deduped: false },
      { ok: true, status: 'ready' },
    ]);
    const ask = () => askPlatformToAuthorize({ botConfig: bot(['lark-user']), openId: 'ou_a' }, deps);
    expect(await ask()).toEqual({ kind: 'sent', deduped: false });
    expect(await ask()).toEqual({ kind: 'sent', deduped: true });
    advance(LINK_RESEND_MS + 1);
    expect(await ask()).toEqual({ kind: 'ready' });
    expect(requests).toHaveLength(2);
  });

  it('keeps separate people and scope sets apart', async () => {
    const { requests, deps } = setup();
    const base = { botConfig: bot(['lark-user']) };
    await askPlatformToAuthorize({ ...base, openId: 'ou_a' }, deps);
    await askPlatformToAuthorize({ ...base, openId: 'ou_b' }, deps);
    await askPlatformToAuthorize({ ...base, openId: 'ou_a', scopes: ['x:y'] }, deps);
    expect(requests).toHaveLength(3);
  });

  it('does not remember a request that was not sent, so the next refusal asks again', async () => {
    const { requests, deps } = setup([
      { ok: false, reason: 'failed', detail: 'http 503' },
      { ok: true, status: 'sent', deduped: false },
    ]);
    const ask = () => askPlatformToAuthorize({ botConfig: bot(['lark-user']), openId: 'ou_a' }, deps);
    expect((await ask()).kind).toBe('unavailable');
    expect(await ask()).toEqual({ kind: 'sent', deduped: false });
    expect(requests).toHaveLength(2);
  });

  it('lets a valid caller retry when the shared request stopped on another caller\'s fence', async () => {
    const { requests, deps } = setup();
    let resolveUnion!: (value: string) => void;
    deps.unionIdFor.mockReturnValue(new Promise<string | null>(resolve => { resolveUnion = resolve; }));
    let allowA = true;
    let bFenceCalls = 0;
    const args = { botConfig: bot(['bytecloud']), openId: 'ou_a' };
    const a = askPlatformToAuthorize({ ...args, stillAllowed: () => allowA }, deps);
    const b = askPlatformToAuthorize({ ...args, stillAllowed: () => { bFenceCalls++; return true; } }, deps);
    allowA = false;
    resolveUnion('on_alice');

    expect(await a).toMatchObject({ kind: 'unavailable', guardRefused: true });
    expect(await b).toEqual({ kind: 'sent', deduped: false });
    expect(bFenceCalls).toBeGreaterThan(0);
    expect(requests).toHaveLength(1);
  });

  it('checks a guarded caller\'s own fence before reusing a recent answer', async () => {
    const { requests, deps } = setup();
    const args = { botConfig: bot(['bytecloud']), openId: 'ou_a' };
    expect(await askPlatformToAuthorize(args, deps)).toEqual({ kind: 'sent', deduped: false });
    expect(await askPlatformToAuthorize({ ...args, stillAllowed: () => false }, deps))
      .toEqual({ kind: 'unavailable' });
    expect(requests).toHaveLength(1);
  });

  it('still coalesces concurrent callers whose guards remain valid', async () => {
    const { requests, deps } = setup();
    let resolveUnion!: (value: string) => void;
    deps.unionIdFor.mockReturnValue(new Promise<string | null>(resolve => { resolveUnion = resolve; }));
    const args = { botConfig: bot(['bytecloud']), openId: 'ou_a', stillAllowed: () => true };
    const a = askPlatformToAuthorize(args, deps);
    const b = askPlatformToAuthorize(args, deps);
    resolveUnion('on_alice');
    expect(await a).toEqual({ kind: 'sent', deduped: false });
    expect(await b).toEqual({ kind: 'sent', deduped: true });
    expect(requests).toHaveLength(1);
  });

  it('revalidates a hosted sent card on retry and preserves its metadata through ready', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(turnGolden.iat * 1000 + 1000);
    const sessionId = 'sess-hosted';
    const turnId = turnClaims.messageId as string;
    try {
      const sourceRef = hostedTurnProvenance.capture({
        appId: 'cli_example', eventId: turnClaims.eventId as string, eventType: turnClaims.eventType as string,
        messageId: turnId, bodySha256: turnClaims.bodySha256 as string,
        generation: 42, incarnation: 7, turnProof: turnGolden.token, turnGrantId: turnClaims.turnGrantId as string,
      });
      hostedTurnProvenance.bind(sourceRef, { appId: 'cli_example', sessionId, turnId, dispatchAttempt: 1 });
      const hostedTurn = {
        turnGrantId: turnClaims.turnGrantId as string,
        authorizeUrl: 'https://platform.example.test/credentials?hostedTurn=grant-2026-0001', expiresAt: 2_000_000,
      };
      const { requests, deps } = setup([
        { ok: true, status: 'sent', deduped: false,
          requestId: 'cr_hosted', expiresAt: 1_999_000, turnGrantId: hostedTurn.turnGrantId, hostedTurn },
        { ok: true, status: 'sent', deduped: true,
          requestId: 'cr_hosted', expiresAt: 1_999_000, turnGrantId: hostedTurn.turnGrantId, hostedTurn },
        { ok: true, status: 'ready',
          requestId: 'cr_hosted', expiresAt: 1_999_000, turnGrantId: hostedTurn.turnGrantId, hostedTurn },
      ]);
      const config = { ...bot(['lark-user']), larkAppId: 'cli_example', larkTransport: { mode: 'hosted' as const, platformUrl: 'https://platform.example.test' } };
      const args = { botConfig: config, unionId: 'on_alice', sessionId, turnId };
      expect(await askPlatformToAuthorize(args, deps)).toEqual({
        kind: 'sent', deduped: false, requestId: 'cr_hosted', expiresAt: 1_999_000,
        turnGrantId: hostedTurn.turnGrantId, hostedTurn,
      });
      expect(requests[0]).toMatchObject({
        sessionId, turnId, platformUrl: 'https://platform.example.test',
        hostedTurn: { turnProof: turnGolden.token, turnGrantId: hostedTurn.turnGrantId,
          requestDigest: expect.stringMatching(/^[a-f0-9]{64}$/) },
      });
      expect(await askPlatformToAuthorize(args, deps)).toMatchObject({
        kind: 'sent', deduped: true, requestId: 'cr_hosted', hostedTurn,
      });
      expect(requests).toHaveLength(2);
      expect(await askPlatformToAuthorize(args, deps)).toMatchObject({
        kind: 'ready', requestId: 'cr_hosted', hostedTurn,
      });
      expect(requests).toHaveLength(3);
      expect(await askPlatformToAuthorize({ ...args, turnId: 'om_without_source' }, deps))
        .toEqual({ kind: 'unavailable' });
      expect(requests).toHaveLength(3);
    } finally {
      hostedTurnProvenance.clearSession(sessionId);
      vi.useRealTimers();
    }
  });

  it('keeps a principal and a steered speaker on their own hosted proofs and reply anchors', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(turnGolden.iat * 1000 + 1000);
    const sessionId = 'sess-hosted-speakers';
    const principalTurnId = turnClaims.messageId as string;
    const steerTurnId = 'om_steer_b';
    const steerGrantId = 'grant-steer-b-0001';
    const steerProof = issueHostedTurnProofForTest({
      eventId: 'evt-steer-b-0001', messageId: steerTurnId,
      turnGrantId: steerGrantId, jti: 'AAAAAAAAAAAAAAAAAAAAAA',
    });
    try {
      const config = { ...bot(['lark-user']), larkAppId: 'cli_example', larkTransport: { mode: 'hosted' as const, platformUrl: 'https://platform.example.test' } };
      for (const [turnId, turnProof, turnGrantId, eventId] of [
        [principalTurnId, turnGolden.token, turnClaims.turnGrantId as string, turnClaims.eventId as string],
        [steerTurnId, steerProof, steerGrantId, 'evt-steer-b-0001'],
      ] as const) {
        const sourceRef = hostedTurnProvenance.capture({
          appId: 'cli_example', eventId, eventType: turnClaims.eventType as string,
          messageId: turnId, bodySha256: turnClaims.bodySha256 as string,
          generation: 42, incarnation: 7, turnProof, turnGrantId,
        });
        hostedTurnProvenance.bind(sourceRef, { appId: 'cli_example', sessionId, turnId, dispatchAttempt: 1 });
      }
      const { requests, deps } = setup();
      await askPlatformToAuthorize({
        botConfig: config, unionId: 'on_a', sessionId, turnId: principalTurnId,
        replyAnchor: { replyToMessageId: principalTurnId, rootMessageId: 'om_root', replyInThread: true },
      }, deps);
      await askPlatformToAuthorize({
        botConfig: config, unionId: 'on_b', sessionId, turnId: steerTurnId,
        replyAnchor: { replyToMessageId: steerTurnId, rootMessageId: 'om_root', replyInThread: true },
      }, deps);
      expect(requests).toHaveLength(2);
      expect(requests[0]).toMatchObject({
        unionId: 'on_a', turnId: principalTurnId,
        hostedTurn: { turnProof: turnGolden.token, turnGrantId: turnClaims.turnGrantId },
        replyAnchor: { replyToMessageId: principalTurnId },
      });
      expect(requests[1]).toMatchObject({
        unionId: 'on_b', turnId: steerTurnId,
        hostedTurn: { turnProof: steerProof, turnGrantId: steerGrantId },
        replyAnchor: { replyToMessageId: steerTurnId },
      });
      expect(requests[1]!.hostedTurn?.requestDigest).not.toBe(requests[0]!.hostedTurn?.requestDigest);
    } finally {
      hostedTurnProvenance.clearSession(sessionId);
      vi.useRealTimers();
    }
  });

  describe('sessionless /login ingress source', () => {
    const config = {
      ...bot(['lark-user']),
      larkAppId: 'cli_example',
      larkTransport: { mode: 'hosted' as const, platformUrl: 'https://platform.example.test' },
    };

    function captureLoginSource(messageId = 'om_login_1') {
      const nowSec = Math.floor(Date.now() / 1000);
      const turnGrantId = `grant-login-${messageId}`;
      const proof = issueHostedTurnProofForTest({
        appId: 'cli_example',
        eventId: `evt-${messageId}`,
        eventType: 'im.message.receive_v1',
        messageId,
        turnGrantId,
        hostedGeneration: 42,
        hostedIncarnation: 7,
        iat: nowSec - 1,
        exp: nowSec + 59,
        jti: 'AAAAAAAAAAAAAAAAAAAAAA',
      });
      const sourceRef = hostedTurnProvenance.capture({
        appId: 'cli_example',
        eventId: `evt-${messageId}`,
        eventType: 'im.message.receive_v1',
        messageId,
        generation: 42,
        incarnation: 7,
        turnProof: proof,
        turnGrantId,
      });
      return { sourceRef, proof, turnGrantId };
    }

    it('resolves the ALS ingress ref into digest material bound to the wire ids', () => {
      const messageId = 'om_login_resolve_1';
      const { sourceRef, proof, turnGrantId } = captureLoginSource(messageId);
      const material = hostedTurnGrantSourceFromIngressRef(config, sourceRef, {
        messageId, sessionId: messageId, turnId: messageId,
      });
      expect(material).toMatchObject({ turnGrantId });
      expect(material?.turnProof).toBe(proof);
      expect(material?.requestDigest).toMatch(/^[a-f0-9]{64}$/);
    });

    it.each([
      ['non-hosted transport', { larkTransport: { mode: 'direct' as const } }, 'any-ref', undefined],
      ['hosted without an ALS ref', config, undefined, null],
    ])('returns the right sentinel for %s', (_label, cfg, ref, expected) => {
      const result = hostedTurnGrantSourceFromIngressRef(cfg as any, ref, {
        messageId: 'om_login_1', sessionId: 'om_login_1', turnId: 'om_login_1',
      });
      expect(result).toBe(expected);
    });

    it('fails closed when the ref belongs to another app or another message', () => {
      const { sourceRef } = captureLoginSource('om_login_1');
      expect(hostedTurnGrantSourceFromIngressRef(config, sourceRef, {
        messageId: 'om_login_1', sessionId: 'sess-1', turnId: 'om_login_1',
      })).not.toBeNull();
      expect(hostedTurnGrantSourceFromIngressRef({ ...config, larkAppId: 'other_app' }, sourceRef, {
        messageId: 'om_login_1', sessionId: 'sess-1', turnId: 'om_login_1',
      })).toBeNull();
      expect(hostedTurnGrantSourceFromIngressRef(config, sourceRef, {
        messageId: 'om_login_other', sessionId: 'sess-1', turnId: 'om_login_other',
      })).toBeNull();
    });

    it('rejects wire ids outside the platform credentialGrantID shape', () => {
      const { sourceRef } = captureLoginSource('om_login_badid');
      expect(hostedTurnGrantSourceFromIngressRef(config, sourceRef, {
        messageId: 'om_login_badid', sessionId: 'bad session id!', turnId: 'om_login_badid',
      })).toBeNull();
    });

    it('sends an explicit ingress source even though no dispatch turn is bound', async () => {
      const messageId = 'om_login_send_1';
      const { sourceRef, turnGrantId } = captureLoginSource(messageId);
      // No bind()/bindForDispatch(): resolveTurn would be null.
      const hostedTurn = hostedTurnGrantSourceFromIngressRef(config, sourceRef, {
        messageId, sessionId: messageId, turnId: messageId,
      });
      const { requests, deps } = setup();
      const result = await askPlatformToAuthorize({
        botConfig: config, unionId: 'on_alice',
        sessionId: messageId, turnId: messageId, hostedTurn,
      }, deps);
      expect(result.kind).toBe('sent');
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        sessionId: messageId, turnId: messageId, platformUrl: 'https://platform.example.test',
        hostedTurn: { turnGrantId, requestDigest: expect.stringMatching(/^[a-f0-9]{64}$/) },
      });
    });

    it('does not send when the caller explicitly resolves null (no valid ingress proof)', async () => {
      const { requests, deps } = setup();
      const result = await askPlatformToAuthorize({
        botConfig: config, unionId: 'on_alice',
        sessionId: 'sess-x', turnId: 'om_login_none', hostedTurn: null,
      }, deps);
      expect(result).toEqual({ kind: 'unavailable' });
      expect(requests).toHaveLength(0);
    });
  });
});

it('publishes exact-scope ready evidence only from a current platform ready response',async()=>{
 const platform=await import('../src/core/platform-credential-source.js');
 const {observePlatformAuthorizationReady}=await import('../src/core/platform-authorization-request.js');
 const binding=vi.spyOn(platform,'activePlatformCredentialBindingKey').mockReturnValue('test-binding');
 const seen:any[]=[];const stop=observePlatformAuthorizationReady(r=>seen.push(r));
 try{
  const f=setup([{ok:true,status:'ready'}]);
  expect(await askPlatformToAuthorize({botConfig:bot(['lark-user']),openId:'ou_a',scopes:['doc:write'],isCurrent:()=>true},f.deps)).toMatchObject({kind:'ready'});
  expect(seen).toHaveLength(1);expect(seen[0]).toMatchObject({appId:'cli_bot',openId:'ou_a',unionId:'on_alice',tools:['lark-cli'],scopes:['doc:write'],bindingKey:'test-binding'});
  let live=true;const g=setup([{ok:true,status:'ready'}]);g.deps.request.mockImplementation(async()=>{live=false;return{ok:true,status:'ready'};});
  expect(await askPlatformToAuthorize({botConfig:bot(['lark-user']),openId:'ou_b',scopes:['doc:write'],isCurrent:()=>live},g.deps)).toMatchObject({kind:'unavailable'});
  expect(seen).toHaveLength(1);
 }finally{stop();binding.mockRestore();}
});
