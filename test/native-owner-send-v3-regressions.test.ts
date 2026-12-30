/**
 * Independent isolated regressions for PR #6801 review 6548711318 (3 new P2s):
 * 1. Late `settleSucceeded` from an expired lease owner must NEVER overwrite a
 *    new owner's settled durable receipt or preempt a live `in_flight` claim.
 * 2. Unknown or lost source Bot self `open_id` must disable `@Bot` dispatch
 *    across context, direct preview, confirm, and post-restart recovery (0 POSTs)
 *    without relying on display names, while preserving ordinary topic replies,
 *    direct/same-app dispatch with known self, and cross-app platform blocking.
 * 3. Localized card draft extraction must match FeishuCardRenderer's locale
 *    selection & fallback semantics (default-only, en-only, default+en, empty
 *    fallback) while keeping CoT/tools/footer/button filtering intact.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  NativeOwnerSendService,
  type NativeOwnerSendBotConfig,
  type NativeOwnerSendServiceDeps,
} from '../src/core/native-owner-send.js';
import {
  NativeOwnerSendProbeCoordinator,
  type NativeOwnerProbeIdentity,
  type NativeOwnerSendProbeDeps,
} from '../src/core/native-owner-send-probe.js';
import { NATIVE_OWNER_SEND_SCOPE } from '../src/core/native-owner-send-policy.js';
import { sendOwnerTextViaPrivateBot } from '../src/core/owner-bot-user-send.js';
import {
  buildNativeOwnerDraftSource,
  extractVisibleAiReplyDraft,
  selectLocalizedCardText,
} from '../src/dashboard/web/session-history/native-owner-draft.js';
import type { HistoryMessageItem } from '../src/dashboard/web/session-history/types.js';
import type { Session } from '../src/types.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'botmux-nos-v3-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeProbeDeps(overrides: Partial<NativeOwnerSendProbeDeps> = {}): NativeOwnerSendProbeDeps {
  return {
    fetchApplicationInfo: vi.fn(async () => ({
      ok: true as const,
      payload: {
        code: 0,
        data: { app: { scopes: [{ scope: NATIVE_OWNER_SEND_SCOPE, token_types: ['user'] }] } },
      },
    })),
    fetchApplicationScopes: vi.fn(async () => ({ ok: false as const })),
    lookupAppVersionReview: vi.fn(async () => ({ state: 'not_in_review' as const })),
    inspectTokenMetadata: vi.fn(() => ({
      exists: true,
      accessValid: true,
      refreshValid: true,
      hasScopeMetadata: true,
      missingRequiredScopes: [],
      explicitlyRequestedOnDemand: true,
      userName: 'Owner Tester',
    })),
    resolveToken: vi.fn(async () => ({
      accessToken: 'u-live-token',
      scopes: [NATIVE_OWNER_SEND_SCOPE],
    })),
    fetchUserInfo: vi.fn(async () => ({
      status: 200,
      json: { code: 0, data: { open_id: 'ou_owner_a', name: 'Owner Tester', tenant_key: 'tk_1' } },
    })),
    readBinding: vi.fn(() => null),
    probePlatform: vi.fn(async () => ({
      bound: false,
      endpointDeployed: false,
      larkUserScopesStatus: 'unknown',
      sendAsUserSupported: false,
      userAuthorizedSendAsUser: false,
      readGroupAsUserSupported: false,
      readP2pAsUserSupported: false,
    })),
    ...overrides,
  };
}

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    sessionId: 'sess_v3_1',
    chatId: 'oc_regular_group',
    chatType: 'group',
    rootMessageId: 'om_origin_root_1',
    larkAppId: 'cli_source_bot',
    status: 'active',
    ...overrides,
  } as Session;
}

describe('P2 #1: late settleSucceeded from expired lease owner never overwrites takeover receipt or live in_flight', () => {
  function createLeaseHarness() {
    const dataDir = makeTempDir('botmux-v3-lease-');
    let clock = 1_760_000_000_000;
    const wireCalls: Array<{ uuid: string; body: Record<string, unknown> }> = [];
    const session = makeSession();
    const bot: NativeOwnerSendBotConfig = {
      larkAppId: 'cli_source_bot',
      larkAppSecret: 'sec_src',
      name: 'Source Bot',
      brand: 'feishu',
      allowedUsers: ['ou_owner_a'],
      ownerOpenId: 'ou_owner_a',
      nativeOwnerSendEnabled: true,
    };
    const owner: NativeOwnerProbeIdentity = {
      state: 'resolved',
      openId: 'ou_owner_a',
      unionId: 'on_owner_a',
      name: 'Owner Tester',
    };

    function buildInstance(opts: {
      pid: number;
      isPidAlive?: (pid: number) => boolean;
      onPost: (callIndex: number, uuid: string) => Promise<{ status: number; json: unknown }>;
    }) {
      const probeDeps = makeProbeDeps({ now: () => clock, readUserTokenEpoch: () => 1 });
      const post = async (_url: string, body: unknown) => {
        const rec = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
        const uuid = typeof rec.uuid === 'string' ? rec.uuid : '';
        wireCalls.push({ uuid, body: rec });
        return opts.onPost(wireCalls.length, uuid);
      };
      const deps: NativeOwnerSendServiceDeps = {
        ledgerDataDir: dataDir,
        pid: opts.pid,
        isPidAlive: opts.isPidAlive ?? (() => true),
        now: () => clock,
        readBot: () => bot,
        readBotName: () => bot.name,
        readBotOpenId: () => 'ou_source_self',
        readOwner: () => owner,
        findSession: id => (id === session.sessionId ? session : undefined),
        isSessionGroup: () => false,
        resolveChatMode: async () => 'group',
        fetchChatBotRosterPage: async () => ({
          ok: true,
          page: {
            items: [
              { botId: 'ou_source_self', botName: 'Source Bot' },
              { botId: 'ou_other_bot', botName: 'Other Bot' },
            ],
            hasMore: false,
          },
        }),
        probeCoordinator: new NativeOwnerSendProbeCoordinator(probeDeps, 30_000),
        probeDeps,
        readUserTokenEpoch: () => 1,
        sendPrivateBot: (input, overrides) => sendOwnerTextViaPrivateBot(input, {
          checkScopes: vi.fn(() => ({ state: 'ready', missingScopes: [] })) as any,
          resolveToken: vi.fn(async () => ({ accessToken: 'u-tok', scopes: [NATIVE_OWNER_SEND_SCOPE] })) as any,
          post: post as any,
          noteOutbound: vi.fn(),
          provenanceDataDir: dataDir,
          ...overrides,
        }),
        noteOwnerMessageAliases: vi.fn(),
        listLocalDaemons: async () => [],
      };
      return new NativeOwnerSendService(deps);
    }

    return {
      dataDir,
      wireCalls,
      buildInstance,
      advanceClock: (ms: number) => { clock += ms; },
    };
  }

  it('does not let stale instance A overwrite takeover instance B settled receipt across subsequent confirm, re-preview, and restart replays', async () => {
    const h = createLeaseHarness();
    let releaseA!: (res: { status: number; json: unknown }) => void;

    const serviceA = h.buildInstance({
      pid: 4001,
      onPost: async () => new Promise(resolve => { releaseA = resolve; }),
    });
    const serviceB = h.buildInstance({
      pid: 4002,
      onPost: async () => ({ status: 200, json: { code: 0, data: { message_id: 'om_lease_B_receipt' } } }),
    });

    const pA = await serviceA.createPreview('sess_v3_1', {
      mode: 'reply_origin_topic',
      text: 'Lease takeover receipt integrity test',
    });
    const confirmAPromise = serviceA.confirmSend('sess_v3_1', {
      confirmationToken: pA.confirmationToken,
      clientRequestId: pA.clientRequestId,
      payloadDigest: pA.payloadDigest,
      bodyText: pA.bodyText,
    });
    await new Promise(resolve => setTimeout(resolve, 15));
    expect(h.wireCalls).toHaveLength(1);

    // Advance past 90s in-flight lease -> B takes over with exact same clientRequestId & uuid and settles om_lease_B_receipt.
    h.advanceClock(91_000);
    const pB = await serviceB.createPreview('sess_v3_1', {
      mode: 'reply_origin_topic',
      text: 'Lease takeover receipt integrity test',
    });
    expect(pB.clientRequestId).toBe(pA.clientRequestId);
    const resB = await serviceB.confirmSend('sess_v3_1', {
      confirmationToken: pB.confirmationToken,
      clientRequestId: pB.clientRequestId,
      payloadDigest: pB.payloadDigest,
      bodyText: pB.bodyText,
    });
    expect(resB.sent).toBe(true);
    expect(resB.messageId).toBe('om_lease_B_receipt');
    expect(h.wireCalls).toHaveLength(2);
    expect(h.wireCalls[1]!.uuid).toBe(h.wireCalls[0]!.uuid);

    // Stale instance A finally resolves late with a DIFFERENT receipt om_lease_A_receipt!
    releaseA({ status: 200, json: { code: 0, data: { message_id: 'om_lease_A_receipt' } } });
    const resA = await confirmAPromise;
    expect(resA.sent).toBe(true);
    expect(resA.messageId).toBe('om_lease_A_receipt');

    // Durable ledger MUST still retain B's authoritative receipt (never overwritten by stale A).
    const diskLedger = JSON.parse(readFileSync(join(h.dataDir, 'native-owner-send-ledger.json'), 'utf8'));
    expect(diskLedger.records[pA.clientRequestId].state).toBe('succeeded');
    expect(diskLedger.records[pA.clientRequestId].messageId).toBe('om_lease_B_receipt');

    // Replay on A, replay on B, restart C original retry, and restart C re-preview+confirm MUST ALL return B's receipt with 0 extra POSTs!
    const replayOnA = await serviceA.confirmSend('sess_v3_1', {
      confirmationToken: pA.confirmationToken,
      clientRequestId: pA.clientRequestId,
      payloadDigest: pA.payloadDigest,
      bodyText: pA.bodyText,
    });
    expect(replayOnA).toMatchObject({ sent: true, replayed: true, messageId: 'om_lease_B_receipt' });

    const serviceC = h.buildInstance({
      pid: 4003,
      onPost: async () => ({ status: 200, json: { code: 0, data: { message_id: 'om_should_never_post' } } }),
    });
    const replayAfterRestartOrig = await serviceC.confirmSend('sess_v3_1', {
      confirmationToken: pA.confirmationToken,
      clientRequestId: pA.clientRequestId,
      payloadDigest: pA.payloadDigest,
      bodyText: pA.bodyText,
    });
    expect(replayAfterRestartOrig).toMatchObject({ sent: true, replayed: true, messageId: 'om_lease_B_receipt' });

    const pC = await serviceC.createPreview('sess_v3_1', {
      mode: 'reply_origin_topic',
      text: 'Lease takeover receipt integrity test',
    });
    expect(pC.clientRequestId).toBe(pA.clientRequestId);
    const replayAfterRestartRepreview = await serviceC.confirmSend('sess_v3_1', {
      confirmationToken: pC.confirmationToken,
      clientRequestId: pC.clientRequestId,
      payloadDigest: pC.payloadDigest,
      bodyText: pC.bodyText,
    });
    expect(replayAfterRestartRepreview).toMatchObject({ sent: true, replayed: true, messageId: 'om_lease_B_receipt' });
    expect(h.wireCalls).toHaveLength(2);
  });

  it('does not let stale instance A preemptively settle another instance B active in_flight claim', async () => {
    const h = createLeaseHarness();
    let releaseA!: (res: { status: number; json: unknown }) => void;
    let releaseB!: (res: { status: number; json: unknown }) => void;

    const serviceA = h.buildInstance({
      pid: 4011,
      onPost: async () => new Promise(resolve => { releaseA = resolve; }),
    });
    const serviceB = h.buildInstance({
      pid: 4012,
      onPost: async () => new Promise(resolve => { releaseB = resolve; }),
    });

    const pA = await serviceA.createPreview('sess_v3_1', {
      mode: 'reply_origin_topic',
      text: 'Do not preempt active B in_flight',
    });
    const promiseA = serviceA.confirmSend('sess_v3_1', {
      confirmationToken: pA.confirmationToken,
      clientRequestId: pA.clientRequestId,
      payloadDigest: pA.payloadDigest,
      bodyText: pA.bodyText,
    });
    await new Promise(resolve => setTimeout(resolve, 15));

    // Expire A's lease -> B takes over and stays actively in_flight.
    h.advanceClock(91_000);
    const pB = await serviceB.createPreview('sess_v3_1', {
      mode: 'reply_origin_topic',
      text: 'Do not preempt active B in_flight',
    });
    const promiseB = serviceB.confirmSend('sess_v3_1', {
      confirmationToken: pB.confirmationToken,
      clientRequestId: pB.clientRequestId,
      payloadDigest: pB.payloadDigest,
      bodyText: pB.bodyText,
    });
    await new Promise(resolve => setTimeout(resolve, 15));
    expect(h.wireCalls).toHaveLength(2);

    // Stale A resolves WHILE B is still in_flight!
    releaseA({ status: 200, json: { code: 0, data: { message_id: 'om_stale_A_early' } } });
    const resA = await promiseA;
    expect(resA.sent).toBe(true);

    // Ledger MUST STILL be `in_flight` owned by B (pid 4012), NOT prematurely marked succeeded with A's receipt!
    const midLedger = JSON.parse(readFileSync(join(h.dataDir, 'native-owner-send-ledger.json'), 'utf8'));
    expect(midLedger.records[pA.clientRequestId].state).toBe('in_flight');
    expect(midLedger.records[pA.clientRequestId].inFlightOwner.pid).toBe(4012);

    // A concurrent retry while B is still in_flight MUST see 409 send_in_progress (0 extra POSTs).
    await expect(serviceA.confirmSend('sess_v3_1', {
      confirmationToken: pA.confirmationToken,
      clientRequestId: pA.clientRequestId,
      payloadDigest: pA.payloadDigest,
      bodyText: pA.bodyText,
    })).rejects.toMatchObject({ code: 'send_in_progress', status: 409 });

    // Now B completes normally -> B's authoritative receipt settles on disk.
    releaseB({ status: 200, json: { code: 0, data: { message_id: 'om_active_B_final' } } });
    const resB = await promiseB;
    expect(resB).toMatchObject({ sent: true, replayed: false, messageId: 'om_active_B_final' });

    const finalLedger = JSON.parse(readFileSync(join(h.dataDir, 'native-owner-send-ledger.json'), 'utf8'));
    expect(finalLedger.records[pA.clientRequestId].state).toBe('succeeded');
    expect(finalLedger.records[pA.clientRequestId].messageId).toBe('om_active_B_final');
    expect(h.wireCalls).toHaveLength(2);
  });

  it('preserves legitimate active-owner settlement and prevents stale-owner late failure from corrupting takeover receipt', async () => {
    const h = createLeaseHarness();
    // Positive control: legitimate single active owner settles cleanly and replays without extra POST.
    const svcNormal = h.buildInstance({
      pid: 4021,
      onPost: async () => ({ status: 200, json: { code: 0, data: { message_id: 'om_normal_owner_ok' } } }),
    });
    const pNormal = await svcNormal.createPreview('sess_v3_1', {
      mode: 'reply_origin_topic',
      text: 'Normal active owner settlement positive control',
    });
    const resNormal = await svcNormal.confirmSend('sess_v3_1', {
      confirmationToken: pNormal.confirmationToken,
      clientRequestId: pNormal.clientRequestId,
      payloadDigest: pNormal.payloadDigest,
      bodyText: pNormal.bodyText,
    });
    expect(resNormal).toMatchObject({ sent: true, replayed: false, messageId: 'om_normal_owner_ok' });
    const replayNormal = await svcNormal.confirmSend('sess_v3_1', {
      confirmationToken: pNormal.confirmationToken,
      clientRequestId: pNormal.clientRequestId,
      payloadDigest: pNormal.payloadDigest,
      bodyText: pNormal.bodyText,
    });
    expect(replayNormal).toMatchObject({ sent: true, replayed: true, messageId: 'om_normal_owner_ok' });
    expect(h.wireCalls).toHaveLength(1);

    // Stale instance A fails with network error AFTER takeover B already settled succeeded:
    // neither disk receipt nor A's subsequent replay may regress to uncertain or re-POST!
    let rejectA!: (err: Error) => void;
    const svcA = h.buildInstance({
      pid: 4031,
      onPost: async () => new Promise((_, reject) => { rejectA = reject; }),
    });
    const svcB = h.buildInstance({
      pid: 4032,
      onPost: async () => ({ status: 200, json: { code: 0, data: { message_id: 'om_B_settled_before_A_err' } } }),
    });
    const pStale = await svcA.createPreview('sess_v3_1', {
      mode: 'reply_origin_topic',
      text: 'Stale A network failure after B settled',
    });
    const promA = svcA.confirmSend('sess_v3_1', {
      confirmationToken: pStale.confirmationToken,
      clientRequestId: pStale.clientRequestId,
      payloadDigest: pStale.payloadDigest,
      bodyText: pStale.bodyText,
    });
    await new Promise(resolve => setTimeout(resolve, 15));

    h.advanceClock(91_000);
    const pTakeover = await svcB.createPreview('sess_v3_1', {
      mode: 'reply_origin_topic',
      text: 'Stale A network failure after B settled',
    });
    expect(pTakeover.clientRequestId).toBe(pStale.clientRequestId);
    const resTakeover = await svcB.confirmSend('sess_v3_1', {
      confirmationToken: pTakeover.confirmationToken,
      clientRequestId: pTakeover.clientRequestId,
      payloadDigest: pTakeover.payloadDigest,
      bodyText: pTakeover.bodyText,
    });
    expect(resTakeover).toMatchObject({ sent: true, messageId: 'om_B_settled_before_A_err' });

    rejectA(new Error('late timeout from stale A'));
    await expect(promA).rejects.toMatchObject({ code: 'lark_send_network' });

    // Disk ledger stays succeeded with B's receipt AND retrying on A returns B's receipt with 0 extra POSTs!
    const ledgerAfterErr = JSON.parse(readFileSync(join(h.dataDir, 'native-owner-send-ledger.json'), 'utf8'));
    expect(ledgerAfterErr.records[pStale.clientRequestId].state).toBe('succeeded');
    expect(ledgerAfterErr.records[pStale.clientRequestId].messageId).toBe('om_B_settled_before_A_err');

    const replayOnAAfterErr = await svcA.confirmSend('sess_v3_1', {
      confirmationToken: pStale.confirmationToken,
      clientRequestId: pStale.clientRequestId,
      payloadDigest: pStale.payloadDigest,
      bodyText: pStale.bodyText,
    });
    expect(replayOnAAfterErr).toMatchObject({ sent: true, replayed: true, messageId: 'om_B_settled_before_A_err' });
    expect(h.wireCalls).toHaveLength(3);
  });

  it('prevents same-daemon lease takeover from being preempted by stale attempt and preserves slow delivery after unowned reconcile', async () => {
    const h = createLeaseHarness();
    let releaseAttempt1!: (res: { status: number; json: unknown }) => void;
    let releaseAttempt2!: (res: { status: number; json: unknown }) => void;
    let attemptCount = 0;

    // Single singleton NativeOwnerSendService handling both stale attempt 1 and takeover attempt 2.
    const singleton = h.buildInstance({
      pid: 4041,
      onPost: async () => {
        attemptCount += 1;
        if (attemptCount === 1) return new Promise(resolve => { releaseAttempt1 = resolve; });
        if (attemptCount === 2) return new Promise(resolve => { releaseAttempt2 = resolve; });
        return { status: 200, json: { code: 0, data: { message_id: 'om_slow_unowned_delivered' } } };
      },
    });

    const p1 = await singleton.createPreview('sess_v3_1', {
      mode: 'reply_origin_topic',
      text: 'Same-daemon takeover fencing test',
    });
    const prom1 = singleton.confirmSend('sess_v3_1', {
      confirmationToken: p1.confirmationToken,
      clientRequestId: p1.clientRequestId,
      payloadDigest: p1.payloadDigest,
      bodyText: p1.bodyText,
    });
    await new Promise(resolve => setTimeout(resolve, 15));

    // Expire attempt 1's 90s lease -> re-preview & confirm attempt 2 on the SAME singleton instance!
    h.advanceClock(91_000);
    const p2 = await singleton.createPreview('sess_v3_1', {
      mode: 'reply_origin_topic',
      text: 'Same-daemon takeover fencing test',
    });
    expect(p2.clientRequestId).toBe(p1.clientRequestId);
    const prom2 = singleton.confirmSend('sess_v3_1', {
      confirmationToken: p2.confirmationToken,
      clientRequestId: p2.clientRequestId,
      payloadDigest: p2.payloadDigest,
      bodyText: p2.bodyText,
    });
    await new Promise(resolve => setTimeout(resolve, 15));

    // Stale attempt 1 completes while attempt 2 is STILL live in_flight on the SAME daemon!
    releaseAttempt1({ status: 200, json: { code: 0, data: { message_id: 'om_same_daemon_stale_1' } } });
    await prom1;
    const midLedger = JSON.parse(readFileSync(join(h.dataDir, 'native-owner-send-ledger.json'), 'utf8'));
    expect(midLedger.records[p1.clientRequestId].state).toBe('in_flight');

    // Attempt 2 completes -> authoritative receipt settles cleanly on disk.
    releaseAttempt2({ status: 200, json: { code: 0, data: { message_id: 'om_same_daemon_takeover_2' } } });
    const res2 = await prom2;
    expect(res2).toMatchObject({ sent: true, messageId: 'om_same_daemon_takeover_2' });
    const finalLedger = JSON.parse(readFileSync(join(h.dataDir, 'native-owner-send-ledger.json'), 'utf8'));
    expect(finalLedger.records[p1.clientRequestId].state).toBe('succeeded');
    expect(finalLedger.records[p1.clientRequestId].messageId).toBe('om_same_daemon_takeover_2');

    // Unowned reconcile case: slow attempt reconciled to uncertain at 91s with NO takeover still settles its real receipt!
    let releaseSlow!: (res: { status: number; json: unknown }) => void;
    const svcSlow = h.buildInstance({
      pid: 4042,
      onPost: async () => new Promise(resolve => { releaseSlow = resolve; }),
    });
    const pSlow = await svcSlow.createPreview('sess_v3_1', {
      mode: 'reply_origin_topic',
      text: 'Slow unowned reconcile delivery test',
    });
    const promSlow = svcSlow.confirmSend('sess_v3_1', {
      confirmationToken: pSlow.confirmationToken,
      clientRequestId: pSlow.clientRequestId,
      payloadDigest: pSlow.payloadDigest,
      bodyText: pSlow.bodyText,
    });
    await new Promise(resolve => setTimeout(resolve, 15));

    // Trigger reconcile via an unrelated preview past 90s (no takeover happens).
    h.advanceClock(91_000);
    await svcSlow.createPreview('sess_v3_1', {
      mode: 'reply_origin_topic',
      text: 'Unrelated preview triggering pruneExpired',
    });
    const reconciledLedger = JSON.parse(readFileSync(join(h.dataDir, 'native-owner-send-ledger.json'), 'utf8'));
    expect(reconciledLedger.records[pSlow.clientRequestId].state).toBe('uncertain');

    // Slow attempt finally returns HTTP 200 -> receipt MUST be durably settled, 0 duplicate POSTs on replay!
    releaseSlow({ status: 200, json: { code: 0, data: { message_id: 'om_slow_reconciled_ok' } } });
    const resSlow = await promSlow;
    expect(resSlow).toMatchObject({ sent: true, messageId: 'om_slow_reconciled_ok' });
    const settledSlowLedger = JSON.parse(readFileSync(join(h.dataDir, 'native-owner-send-ledger.json'), 'utf8'));
    expect(settledSlowLedger.records[pSlow.clientRequestId].state).toBe('succeeded');
    expect(settledSlowLedger.records[pSlow.clientRequestId].messageId).toBe('om_slow_reconciled_ok');
    const replaySlow = await svcSlow.confirmSend('sess_v3_1', {
      confirmationToken: pSlow.confirmationToken,
      clientRequestId: pSlow.clientRequestId,
      payloadDigest: pSlow.payloadDigest,
      bodyText: pSlow.bodyText,
    });
    expect(replaySlow).toMatchObject({ sent: true, replayed: true, messageId: 'om_slow_reconciled_ok' });
    expect(h.wireCalls).toHaveLength(3);
  });
});

describe('P2 #2: unknown or lost source Bot self open_id disables @Bot dispatch across all paths without affecting ordinary topic replies', () => {
  function makeSelfIdentityHarness(opts: {
    initialSelfOpenId?: string;
    channel?: 'private-bot' | 'platform';
    platformAppId?: string;
    ledgerDataDir?: string;
  }) {
    const dataDir = opts.ledgerDataDir ?? makeTempDir('botmux-v3-self-');
    let selfOpenId: string | undefined = opts.initialSelfOpenId;
    const usePlatform = opts.channel === 'platform';
    const postCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const session = makeSession();
    const bot: NativeOwnerSendBotConfig = {
      larkAppId: 'cli_source_bot',
      larkAppSecret: 'sec_src',
      name: 'Source Bot',
      brand: 'feishu',
      allowedUsers: ['ou_owner_a'],
      ownerOpenId: 'ou_owner_a',
      nativeOwnerSendEnabled: true,
    };
    const owner: NativeOwnerProbeIdentity = {
      state: 'resolved',
      openId: 'ou_owner_a',
      unionId: 'on_owner_a',
      name: 'Owner Tester',
    };
    const probeDeps = makeProbeDeps(usePlatform
      ? {
          inspectTokenMetadata: vi.fn(() => ({
            exists: false,
            accessValid: false,
            refreshValid: false,
            hasScopeMetadata: false,
            missingRequiredScopes: [NATIVE_OWNER_SEND_SCOPE],
            explicitlyRequestedOnDemand: false,
          })),
          resolveToken: vi.fn(async () => null),
          readBinding: vi.fn(() => ({ platformUrl: 'https://platform.example.test', machineId: 'm1', machineToken: 'mt1' })),
          probePlatform: vi.fn(async () => ({
            bound: true,
            endpointDeployed: true,
            larkUserScopesStatus: 'known',
            sendAsUserSupported: true,
            userAuthorizedSendAsUser: true,
            readGroupAsUserSupported: false,
            readP2pAsUserSupported: false,
          })),
        }
      : {});

    const post = vi.fn(async (url: string, body: unknown) => {
      postCalls.push({ url, body: body as Record<string, unknown> });
      return { status: 200, json: { code: 0, data: { message_id: `om_self_test_${postCalls.length}` } } };
    });

    const buildService = () => new NativeOwnerSendService({
      ledgerDataDir: dataDir,
      readBot: () => bot,
      readBotName: () => 'Source Bot',
      readBotOpenId: () => selfOpenId,
      readOwner: () => owner,
      findSession: id => (id === session.sessionId ? session : undefined),
      isSessionGroup: () => false,
      resolveChatMode: async () => 'group',
      fetchChatBotRosterPage: async () => ({
        ok: true,
        page: {
          items: [
            { botId: 'ou_source_self', botName: 'Source Bot' },
            { botId: 'ou_other_bot', botName: 'Other Bot' },
          ],
          hasMore: false,
        },
      }),
      probeCoordinator: new NativeOwnerSendProbeCoordinator(probeDeps, 30_000),
      probeDeps,
      readUserTokenEpoch: () => 1,
      privateBotDeps: {
        checkScopes: vi.fn(() => ({ state: 'ready', missingScopes: [] })) as any,
        resolveToken: vi.fn(async () => ({ accessToken: 'u-tok', scopes: [NATIVE_OWNER_SEND_SCOPE] })) as any,
        post: post as any,
        noteOutbound: vi.fn(),
        provenanceDataDir: dataDir,
      },
      platformDeps: {
        requestGrant: vi.fn(async () => ({
          ok: true as const,
          value: {
            tool: 'lark-cli' as const,
            unionId: 'on_owner_a',
            expiresAt: Date.now() + 600_000,
            variables: {
              LARKSUITE_CLI_APP_ID: opts.platformAppId ?? 'cli_source_bot',
              LARKSUITE_CLI_USER_ACCESS_TOKEN: 'u-plat-tok',
            },
            grantedScopes: [NATIVE_OWNER_SEND_SCOPE, 'im:chat.members:read'],
          },
        })) as any,
        get: vi.fn(async () => ({
          status: 200,
          json: {
            code: 0,
            data: {
              items: [
                { bot_id: 'ou_source_self', bot_name: 'Source Bot' },
                { bot_id: 'ou_other_bot', bot_name: 'Other Bot' },
              ],
              has_more: false,
            },
          },
        })) as any,
        post: post as any,
        resolveUnionId: vi.fn(async () => 'on_owner_a'),
        provenanceDataDir: dataDir,
      },
      noteOwnerMessageAliases: vi.fn(),
      listLocalDaemons: async () => [],
    });

    return {
      dataDir,
      postCalls,
      buildService,
      setSelfOpenId: (next: string | undefined) => { selfOpenId = next; },
    };
  }

  it('disables @Bot dispatch in context and direct preview when readBotOpenId() is undefined, while keeping reply_origin_topic working', async () => {
    const h = makeSelfIdentityHarness({ initialSelfOpenId: undefined });
    const service = h.buildService();

    // 1. Context must NOT offer self (or any target) when self open_id is unknown; reply_origin_topic stays supported!
    const ctx = await service.getSessionContext('sess_v3_1');
    expect(ctx.targetBots).toEqual([]);
    expect(ctx.capabilities.dispatchGroupBot).toEqual({
      supported: false,
      reason: 'self_bot_identity_unknown',
    });
    expect(ctx.capabilities.replyOriginTopic).toEqual({ supported: true });

    // 2. Direct preview bypassing UI for EITHER self OR another Bot must fail closed with 0 POSTs (never relying on botName!).
    await expect(service.createPreview('sess_v3_1', {
      mode: 'dispatch_group_bot',
      text: 'Bypass preview targeting self',
      targetBotId: 'ou_source_self',
      targetBotName: 'Source Bot',
    })).rejects.toMatchObject({
      code: 'self_bot_identity_unknown',
      status: 409,
      details: { providerAttempted: false },
    });
    await expect(service.createPreview('sess_v3_1', {
      mode: 'dispatch_group_bot',
      text: 'Bypass preview targeting other when self unknown',
      targetBotId: 'ou_other_bot',
      targetBotName: 'Other Bot',
    })).rejects.toMatchObject({
      code: 'self_bot_identity_unknown',
      status: 409,
      details: { providerAttempted: false },
    });
    expect(h.postCalls).toHaveLength(0);

    // 3. Ordinary origin-topic reply still succeeds cleanly even when self open_id is unknown!
    const topicPreview = await service.createPreview('sess_v3_1', {
      mode: 'reply_origin_topic',
      text: 'Ordinary reply in origin topic still works',
    });
    const topicRes = await service.confirmSend('sess_v3_1', {
      confirmationToken: topicPreview.confirmationToken,
      clientRequestId: topicPreview.clientRequestId,
      payloadDigest: topicPreview.payloadDigest,
    });
    expect(topicRes.sent).toBe(true);
    expect(h.postCalls).toHaveLength(1);
    expect(h.postCalls[0]!.url).toContain('/messages/om_origin_root_1/reply');
  });

  it('blocks confirmSend and post-restart ledger recovery when self open_id is lost or matches targetBotId, and preserves valid dispatches when known', async () => {
    // 1. Self known at preview, lost before confirm -> blocked with 0 POSTs.
    const hLost = makeSelfIdentityHarness({ initialSelfOpenId: 'ou_source_self' });
    const svc1 = hLost.buildService();
    const p1 = await svc1.createPreview('sess_v3_1', {
      mode: 'dispatch_group_bot',
      text: 'Self lost before confirm',
      targetBotId: 'ou_other_bot',
      targetBotName: 'Other Bot',
    });
    hLost.setSelfOpenId(undefined);
    await expect(svc1.confirmSend('sess_v3_1', {
      confirmationToken: p1.confirmationToken,
      clientRequestId: p1.clientRequestId,
      payloadDigest: p1.payloadDigest,
    })).rejects.toMatchObject({
      code: 'self_bot_identity_unknown',
      status: 409,
      details: { providerAttempted: false },
    });
    expect(hLost.postCalls).toHaveLength(0);

    // 1b. Invalid/blank self open_id OR self open_id matching targetBotId at confirm -> blocked with 0 POSTs.
    hLost.setSelfOpenId('   ');
    await expect(svc1.confirmSend('sess_v3_1', {
      confirmationToken: p1.confirmationToken,
      clientRequestId: p1.clientRequestId,
      payloadDigest: p1.payloadDigest,
    })).rejects.toMatchObject({
      code: 'self_bot_identity_unknown',
      status: 409,
      details: { providerAttempted: false },
    });
    hLost.setSelfOpenId('not_a_valid_open_id');
    await expect(svc1.confirmSend('sess_v3_1', {
      confirmationToken: p1.confirmationToken,
      clientRequestId: p1.clientRequestId,
      payloadDigest: p1.payloadDigest,
    })).rejects.toMatchObject({
      code: 'self_bot_identity_unknown',
      status: 409,
      details: { providerAttempted: false },
    });
    hLost.setSelfOpenId('ou_');
    await expect(svc1.confirmSend('sess_v3_1', {
      confirmationToken: p1.confirmationToken,
      clientRequestId: p1.clientRequestId,
      payloadDigest: p1.payloadDigest,
    })).rejects.toMatchObject({
      code: 'self_bot_identity_unknown',
      status: 409,
      details: { providerAttempted: false },
    });
    hLost.setSelfOpenId('ou_other_bot');
    await expect(svc1.confirmSend('sess_v3_1', {
      confirmationToken: p1.confirmationToken,
      clientRequestId: p1.clientRequestId,
      payloadDigest: p1.payloadDigest,
    })).rejects.toMatchObject({
      code: 'target_bot_not_in_chat',
      status: 409,
      details: { providerAttempted: false },
    });
    expect(hLost.postCalls).toHaveLength(0);

    // 1c. Platform channel with unknown self open_id -> blocked at context and preview with 0 POSTs.
    const hPlatUnknown = makeSelfIdentityHarness({ initialSelfOpenId: undefined, channel: 'platform', platformAppId: 'cli_source_bot' });
    const svcPlatUnknown = hPlatUnknown.buildService();
    const ctxPlatUnknown = await svcPlatUnknown.getSessionContext('sess_v3_1');
    expect(ctxPlatUnknown.targetBots).toEqual([]);
    expect(ctxPlatUnknown.capabilities.dispatchGroupBot).toEqual({
      supported: false,
      reason: 'self_bot_identity_unknown',
    });
    await expect(svcPlatUnknown.createPreview('sess_v3_1', {
      mode: 'dispatch_group_bot',
      text: 'Platform unknown self must fail closed',
      targetBotId: 'ou_other_bot',
      targetBotName: 'Other Bot',
    })).rejects.toMatchObject({
      code: 'self_bot_identity_unknown',
      status: 409,
      details: { providerAttempted: false },
    });
    expect(hPlatUnknown.postCalls).toHaveLength(0);

    // 2. Post-restart recovery of persisted uncertain dispatch ticket when self open_id is unavailable -> 0 POSTs.
    let failFirst = true;
    const hRestart = makeSelfIdentityHarness({ initialSelfOpenId: 'ou_source_self' });
    const origBuild = hRestart.buildService;
    const svcA = new NativeOwnerSendService({
      ledgerDataDir: hRestart.dataDir,
      readBot: () => ({
        larkAppId: 'cli_source_bot',
        larkAppSecret: 'sec_src',
        name: 'Source Bot',
        brand: 'feishu',
        allowedUsers: ['ou_owner_a'],
        ownerOpenId: 'ou_owner_a',
        nativeOwnerSendEnabled: true,
      }),
      readBotName: () => 'Source Bot',
      readBotOpenId: () => 'ou_source_self',
      readOwner: () => ({ state: 'resolved', openId: 'ou_owner_a', unionId: 'on_owner_a', name: 'Owner Tester' }),
      findSession: id => (id === 'sess_v3_1' ? makeSession() : undefined),
      isSessionGroup: () => false,
      resolveChatMode: async () => 'group',
      fetchChatBotRosterPage: async () => ({
        ok: true,
        page: {
          items: [
            { botId: 'ou_source_self', botName: 'Source Bot' },
            { botId: 'ou_other_bot', botName: 'Other Bot' },
          ],
          hasMore: false,
        },
      }),
      probeCoordinator: new NativeOwnerSendProbeCoordinator(makeProbeDeps(), 30_000),
      probeDeps: makeProbeDeps(),
      readUserTokenEpoch: () => 1,
      privateBotDeps: {
        checkScopes: vi.fn(() => ({ state: 'ready', missingScopes: [] })) as any,
        resolveToken: vi.fn(async () => ({ accessToken: 'u-tok', scopes: [NATIVE_OWNER_SEND_SCOPE] })) as any,
        post: vi.fn(async () => {
          if (failFirst) {
            failFirst = false;
            throw new Error('network timeout');
          }
          return { status: 200, json: { code: 0, data: { message_id: 'om_never_after_lost_self' } } };
        }) as any,
        noteOutbound: vi.fn(),
        provenanceDataDir: hRestart.dataDir,
      },
      noteOwnerMessageAliases: vi.fn(),
      listLocalDaemons: async () => [],
    });
    const pRestart = await svcA.createPreview('sess_v3_1', {
      mode: 'dispatch_group_bot',
      text: 'Restart recovery self check',
      targetBotId: 'ou_other_bot',
      targetBotName: 'Other Bot',
    });
    await expect(svcA.confirmSend('sess_v3_1', {
      confirmationToken: pRestart.confirmationToken,
      clientRequestId: pRestart.clientRequestId,
      payloadDigest: pRestart.payloadDigest,
    })).rejects.toMatchObject({ code: 'lark_send_network' });

    // Daemon restarts with readBotOpenId() === undefined -> retrying persisted uncertain ticket MUST be blocked with 0 POSTs!
    hRestart.setSelfOpenId(undefined);
    const svcB = origBuild();
    await expect(svcB.confirmSend('sess_v3_1', {
      confirmationToken: pRestart.confirmationToken,
      clientRequestId: pRestart.clientRequestId,
      payloadDigest: pRestart.payloadDigest,
      bodyText: pRestart.bodyText,
    })).rejects.toMatchObject({
      code: 'self_bot_identity_unknown',
      status: 409,
      details: { providerAttempted: false },
    });
    expect(hRestart.postCalls).toHaveLength(0);

    // 3. Known self -> offers ONLY legitimate other Bot, succeeds for private-bot direct & same-app platform, still blocks cross-app platform!
    const hDirect = makeSelfIdentityHarness({ initialSelfOpenId: 'ou_source_self', channel: 'private-bot' });
    const svcDirect = hDirect.buildService();
    const ctxDirect = await svcDirect.getSessionContext('sess_v3_1');
    expect(ctxDirect.targetBots.map(b => b.targetBotId)).toEqual(['ou_other_bot']);
    const pDirect = await svcDirect.createPreview('sess_v3_1', {
      mode: 'dispatch_group_bot',
      text: 'Valid direct dispatch',
      targetBotId: 'ou_other_bot',
      targetBotName: 'Other Bot',
    });
    const resDirect = await svcDirect.confirmSend('sess_v3_1', {
      confirmationToken: pDirect.confirmationToken,
      clientRequestId: pDirect.clientRequestId,
      payloadDigest: pDirect.payloadDigest,
    });
    expect(resDirect.sent).toBe(true);
    expect(JSON.stringify(hDirect.postCalls[0]!.body)).toContain('ou_other_bot');

    const hSamePlat = makeSelfIdentityHarness({ initialSelfOpenId: 'ou_source_self', channel: 'platform', platformAppId: 'cli_source_bot' });
    const svcSamePlat = hSamePlat.buildService();
    const pSamePlat = await svcSamePlat.createPreview('sess_v3_1', {
      mode: 'dispatch_group_bot',
      text: 'Valid same-app platform dispatch',
      targetBotId: 'ou_other_bot',
      targetBotName: 'Other Bot',
    });
    const resSamePlat = await svcSamePlat.confirmSend('sess_v3_1', {
      confirmationToken: pSamePlat.confirmationToken,
      clientRequestId: pSamePlat.clientRequestId,
      payloadDigest: pSamePlat.payloadDigest,
    });
    expect(resSamePlat.sent).toBe(true);
    expect(JSON.stringify(hSamePlat.postCalls[0]!.body)).toContain('ou_other_bot');

    const hCrossPlat = makeSelfIdentityHarness({ initialSelfOpenId: 'ou_source_self', channel: 'platform', platformAppId: 'cli_other_platform' });
    await expect(hCrossPlat.buildService().createPreview('sess_v3_1', {
      mode: 'dispatch_group_bot',
      text: 'Cross-app platform must remain blocked',
      targetBotId: 'ou_other_bot',
      targetBotName: 'Other Bot',
    })).rejects.toMatchObject({
      code: 'platform_cross_app_bot_dispatch_unsupported',
      status: 409,
    });
    expect(hCrossPlat.postCalls).toHaveLength(0);
  });
});

describe('P2 #3: localized card draft extraction matches renderer locale selection and fallback semantics', () => {
  const bilingualMsg: HistoryMessageItem = {
    messageId: 'om_loc_bilingual_1',
    senderType: 'app',
    senderName: 'Coder Bot',
    msgType: 'interactive',
    card: {
      schema: '2.0',
      elements: [],
      localizedText: {
        default: { blocks: [{ kind: 'markdown', text: '中文答案' }] },
        en: { blocks: [{ kind: 'markdown', text: 'English answer' }] },
      },
    },
  };

  const defaultOnlyMsg: HistoryMessageItem = {
    messageId: 'om_loc_default_only',
    senderType: 'app',
    senderName: 'Coder Bot',
    msgType: 'interactive',
    card: {
      schema: '2.0',
      elements: [],
      localizedText: {
        default: { blocks: [{ kind: 'markdown', text: '仅默认中文答案' }] },
      },
    },
  };

  const enOnlyMsg: HistoryMessageItem = {
    messageId: 'om_loc_en_only',
    senderType: 'app',
    senderName: 'Coder Bot',
    msgType: 'interactive',
    card: {
      schema: '2.0',
      elements: [],
      localizedText: {
        default: { blocks: [] },
        en: { blocks: [{ kind: 'markdown', text: 'English only answer' }] },
      },
    },
  };

  const emptyEnFallbackMsg: HistoryMessageItem = {
    messageId: 'om_loc_empty_en',
    senderType: 'app',
    senderName: 'Coder Bot',
    msgType: 'interactive',
    card: {
      schema: '2.0',
      elements: [],
      localizedText: {
        default: { blocks: [{ kind: 'markdown', text: '默认兜底正文' }] },
        en: { blocks: [{ kind: 'plain', text: '   ' }] },
      },
    },
  };

  const bothEmptyWithFallbackMsg: HistoryMessageItem = {
    messageId: 'om_loc_both_empty_fallback',
    senderType: 'app',
    senderName: 'Coder Bot',
    msgType: 'interactive',
    card: {
      schema: '1.0',
      elements: [],
      localizedText: {
        default: { blocks: [{ kind: 'plain', text: '\u200b  ' }] },
        en: { blocks: [] },
      },
      fallbackText: 'Fallback visible prose',
    },
  };

  const structuredWithHiddenChromeMsg: HistoryMessageItem = {
    messageId: 'om_structured_en_filter',
    senderType: 'app',
    senderName: 'Coder Bot',
    msgType: 'interactive',
    card: {
      schema: '2.0',
      elements: [
        {
          tag: 'collapsible_panel',
          header: { title: { content: 'Thinking' } },
          elements: [{ tag: 'markdown', content: 'SECRET_COT_DO_NOT_LEAK' }],
        },
        {
          tag: 'markdown',
          element_id: 'botmux_turn_tools',
          content: 'INTERNAL_TOOL_LOG_DO_NOT_LEAK',
        },
        {
          tag: 'markdown',
          content: 'Visible English final answer for owner.',
        },
        {
          tag: 'action',
          actions: [{ tag: 'button', text: { tag: 'plain_text', content: 'BUTTON_LABEL_DO_NOT_LEAK' } }],
        },
        {
          tag: 'note',
          elements: [{ tag: 'plain_text', content: 'FOOTER_TOKENS_DO_NOT_LEAK' }],
        },
      ],
    },
  };

  it('extracts English text in en locale and Chinese/default in zh locale for bilingual, default-only, en-only, missing/empty fallback, and preserves CoT/tools/footer/button filtering', () => {
    expect(selectLocalizedCardText(bilingualMsg.card, 'en')?.blocks[0]?.text).toBe('English answer');
    expect(selectLocalizedCardText(bilingualMsg.card, 'zh')?.blocks[0]?.text).toBe('中文答案');

    expect(extractVisibleAiReplyDraft(bilingualMsg, 'en')).toBe('English answer');
    expect(extractVisibleAiReplyDraft(bilingualMsg, 'zh')).toBe('中文答案');
    expect(buildNativeOwnerDraftSource(bilingualMsg, 'Coder Bot', 'en')?.text).toBe('English answer');
    expect(buildNativeOwnerDraftSource(bilingualMsg, 'Coder Bot', 'zh')?.text).toBe('中文答案');

    expect(extractVisibleAiReplyDraft(defaultOnlyMsg, 'en')).toBe('仅默认中文答案');
    expect(extractVisibleAiReplyDraft(defaultOnlyMsg, 'zh')).toBe('仅默认中文答案');

    expect(extractVisibleAiReplyDraft(enOnlyMsg, 'en')).toBe('English only answer');
    expect(extractVisibleAiReplyDraft(enOnlyMsg, 'zh')).toBe('English only answer');

    expect(extractVisibleAiReplyDraft(emptyEnFallbackMsg, 'en')).toBe('默认兜底正文');

    // When both localized entries are empty/invisible, selector returns undefined so renderer & draft extractor identically fall back to card.fallbackText.
    expect(selectLocalizedCardText(bothEmptyWithFallbackMsg.card, 'en')).toBeUndefined();
    expect(selectLocalizedCardText(bothEmptyWithFallbackMsg.card, 'zh')).toBeUndefined();
    expect(extractVisibleAiReplyDraft(bothEmptyWithFallbackMsg, 'en')).toBe('Fallback visible prose');
    expect(extractVisibleAiReplyDraft(bothEmptyWithFallbackMsg, 'zh')).toBe('Fallback visible prose');

    // Structured cards continue filtering CoT collapsible panels, tool logs, action buttons, and footers under locale='en'.
    const filtered = extractVisibleAiReplyDraft(structuredWithHiddenChromeMsg, 'en');
    expect(filtered).toBe('Visible English final answer for owner.');
    expect(filtered).not.toContain('SECRET_COT');
    expect(filtered).not.toContain('INTERNAL_TOOL_LOG');
    expect(filtered).not.toContain('BUTTON_LABEL');
    expect(filtered).not.toContain('FOOTER_TOKENS');

    // Mixed invisible + visible localized blocks omit invisible-only entries; invisible-only fallback returns null;
    // simplified_paragraph button nodes are also filtered out.
    const mixedInvisibleMsg: HistoryMessageItem = {
      messageId: 'om_loc_mixed_inv',
      senderType: 'app',
      senderName: 'Coder Bot',
      msgType: 'interactive',
      card: {
        schema: '1.0',
        elements: [],
        localizedText: {
          default: { blocks: [{ kind: 'markdown', text: '\u200b' }, { kind: 'markdown', text: 'Visible line' }] },
        },
      },
    };
    expect(extractVisibleAiReplyDraft(mixedInvisibleMsg, 'en')).toBe('Visible line');

    const invisibleFallbackMsg: HistoryMessageItem = {
      messageId: 'om_loc_inv_fallback',
      senderType: 'app',
      senderName: 'Coder Bot',
      msgType: 'interactive',
      card: {
        schema: '1.0',
        elements: [],
        localizedText: { default: { blocks: [] } },
        fallbackText: '\u200b   ',
      },
    };
    expect(extractVisibleAiReplyDraft(invisibleFallbackMsg, 'en')).toBeNull();

    const simplifiedBtnMsg: HistoryMessageItem = {
      messageId: 'om_simplified_btn',
      senderType: 'app',
      senderName: 'Coder Bot',
      msgType: 'interactive',
      card: {
        schema: 'simplified',
        elements: [
          {
            tag: 'simplified_paragraph',
            nodes: [
              { tag: 'text', text: 'Clean answer' },
              { tag: 'button', text: { tag: 'plain_text', content: 'CLICK_ME_BUTTON' } },
            ],
          },
        ],
      },
    };
    expect(extractVisibleAiReplyDraft(simplifiedBtnMsg, 'en')).toBe('Clean answer');
  });
});
