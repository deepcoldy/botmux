import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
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
import { sendOwnerTextViaPlatform } from '../src/core/owner-platform-send.js';
import type { Session } from '../src/types.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = 'botmux-nos-dur-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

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
      accessToken: 'u-secret-live-token-must-never-be-persisted',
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
    sessionId: 'sess_dur_1',
    chatId: 'oc_regular_group',
    chatType: 'group',
    rootMessageId: 'om_origin_root_1',
    larkAppId: 'cli_sender_bot',
    status: 'active',
    ...overrides,
  } as Session;
}

interface WireCall {
  url: string;
  body: Record<string, unknown>;
  uuid: string;
}

function createHarness(options: {
  dataDir?: string;
  initialClock?: number;
  channel?: 'private-bot' | 'platform';
  onPost?: (call: WireCall, index: number) => Promise<{ status: number; json: unknown }>;
} = {}) {
  const dataDir = options.dataDir ?? makeTempDir();
  let clock = options.initialClock ?? 1_700_000_000_000;
  let authEpoch = 1;
  let botState: NativeOwnerSendBotConfig = {
    larkAppId: 'cli_sender_bot',
    larkAppSecret: 'sec_top_secret_must_never_be_persisted',
    name: 'Sender Bot',
    brand: 'feishu',
    allowedUsers: ['ou_owner_a'],
    ownerOpenId: 'ou_owner_a',
    nativeOwnerSendEnabled: true,
  };
  let ownerState: NativeOwnerProbeIdentity = {
    state: 'resolved',
    openId: 'ou_owner_a',
    unionId: 'on_owner_a',
    name: 'Owner Tester',
  };
  const session = makeSession();
  const wireCalls: WireCall[] = [];
  const defaultPost = async (url: string, body: unknown) => {
    const rec = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const call: WireCall = {
      url,
      body: rec,
      uuid: typeof rec.uuid === 'string' ? rec.uuid : '',
    };
    wireCalls.push(call);
    if (options.onPost) {
      return options.onPost(call, wireCalls.length);
    }
    return { status: 200, json: { code: 0, data: { message_id: `om_feishu_${wireCalls.length}` } } };
  };

  function buildService(extra: {
    ledgerDataDir?: string | null;
    pid?: number;
    isPidAlive?: (pid: number) => boolean;
    onPost?: (call: WireCall, index: number) => Promise<{ status: number; json: unknown }>;
  } = {}): NativeOwnerSendService {
    const usePlatform = options.channel === 'platform';
    const probeDeps = makeProbeDeps({
      now: () => clock,
      readUserTokenEpoch: () => authEpoch,
      ...(usePlatform ? {
        inspectTokenMetadata: vi.fn(() => ({
          exists: false,
          accessValid: false,
          refreshValid: false,
          hasScopeMetadata: false,
          missingRequiredScopes: [NATIVE_OWNER_SEND_SCOPE],
          explicitlyRequestedOnDemand: false,
        })),
        readBinding: vi.fn(() => ({
          platformUrl: 'https://platform.example.test',
          machineId: 'mach_1',
          machineToken: 'mt_secret_never_persist',
        })),
        probePlatform: vi.fn(async () => ({
          bound: true,
          endpointDeployed: true,
          larkUserScopesStatus: 'known',
          sendAsUserSupported: true,
          userAuthorizedSendAsUser: true,
          readGroupAsUserSupported: false,
          readP2pAsUserSupported: false,
        })),
      } : {}),
    });

    const postImpl = async (url: string, body: unknown) => {
      const rec = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
      const call: WireCall = {
        url,
        body: rec,
        uuid: typeof rec.uuid === 'string' ? rec.uuid : '',
      };
      wireCalls.push(call);
      const handler = extra.onPost ?? options.onPost;
      if (handler) return handler(call, wireCalls.length);
      return { status: 200, json: { code: 0, data: { message_id: `om_feishu_${wireCalls.length}` } } };
    };

    const deps: NativeOwnerSendServiceDeps = {
      readBot: () => botState,
      readBotName: () => botState.name,
      readBotOpenId: () => 'ou_self_bot',
      readOwner: () => ownerState,
      findSession: id => (id === session.sessionId ? session : undefined),
      isSessionGroup: () => false,
      resolveChatMode: vi.fn(async () => 'group'),
      resolveChatName: vi.fn(async () => 'Engineering Group'),
      fetchChatBotRosterPage: vi.fn(async () => ({
        ok: true as const,
        page: {
          items: [
            { botId: 'ou_self_bot', botName: 'Sender Bot' },
            { botId: 'ou_worker_bot_1', botName: 'Reviewer Bot' },
            { botId: 'ou_worker_bot_2', botName: 'Deploy Bot' },
          ],
          hasMore: false,
        },
      })),
      probeCoordinator: new NativeOwnerSendProbeCoordinator(probeDeps, 30_000),
      probeDeps,
      readUserTokenEpoch: () => authEpoch,
      sendPrivateBot: (input, overrides) => sendOwnerTextViaPrivateBot(input, {
        checkScopes: vi.fn(() => ({ state: 'ready', missingScopes: [] })) as any,
        resolveToken: vi.fn(async () => ({ accessToken: 'u-live-tok', scopes: [NATIVE_OWNER_SEND_SCOPE] })) as any,
        post: postImpl as any,
        noteOutbound: vi.fn(),
        provenanceDataDir: dataDir,
        ...overrides,
      }),
      platformDeps: {
        requestGrant: vi.fn(async () => ({
          ok: true as const,
          value: {
            tool: 'lark-cli' as const,
            unionId: 'on_owner_a',
            variables: {
              // Same-app platform grant shares the source Bot open_id namespace for verifiable @Bot dispatch.
              LARKSUITE_CLI_APP_ID: 'cli_sender_bot',
              LARKSUITE_CLI_USER_ACCESS_TOKEN: 'u-platform-tok',
            },
            expiresAt: Date.now() + 600_000,
          },
        })) as any,
        post: postImpl as any,
        get: vi.fn(async () => ({
          status: 200,
          json: {
            code: 0,
            data: {
              items: [
                { bot_id: 'ou_self_bot', bot_name: 'Sender Bot' },
                { bot_id: 'ou_worker_bot_1', bot_name: 'Reviewer Bot' },
                { bot_id: 'ou_worker_bot_2', bot_name: 'Deploy Bot' },
              ],
              has_more: false,
            },
          },
        })) as any,
        resolveUnionId: vi.fn(async () => 'on_owner_a'),
        provenanceDataDir: dataDir,
      },
      noteOwnerMessageAliases: vi.fn(),
      listLocalDaemons: vi.fn(async () => []),
      now: () => clock,
      ...(extra.ledgerDataDir !== undefined ? { ledgerDataDir: extra.ledgerDataDir } : { ledgerDataDir: dataDir }),
      ...(extra.pid !== undefined ? { pid: extra.pid } : {}),
      ...(extra.isPidAlive ? { isPidAlive: extra.isPidAlive } : {}),
    } as NativeOwnerSendServiceDeps;

    return new NativeOwnerSendService(deps);
  }

  return {
    dataDir,
    wireCalls,
    buildService,
    defaultPost,
    setBot: (patch: Partial<NativeOwnerSendBotConfig>) => { botState = { ...botState, ...patch }; },
    setOwner: (next: NativeOwnerProbeIdentity) => { ownerState = next; },
    bumpEpoch: () => { authEpoch += 1; },
    advanceClock: (ms: number) => { clock += ms; },
    now: () => clock,
  };
}

describe('P1: durable idempotency across daemon restart, re-preview, cross-instance race, and storage faults', () => {
  it('preserves exact clientRequestId and Feishu 50-byte uuid across daemon restart for both original retry and same-operation re-preview (reply_origin_topic)', async () => {
    let postAttempt = 0;
    const h = createHarness({
      onPost: async () => {
        postAttempt += 1;
        if (postAttempt === 1) {
          throw new Error('ECONNRESET after provider accepted');
        }
        return { status: 200, json: { code: 0, data: { message_id: 'om_recovered_reply_1' } } };
      },
    });

    const service1 = h.buildService();
    const secretBody = 'CONFIDENTIAL_DRAFT_BODY_MUST_NOT_TOUCH_DISK_12345';
    const p1 = await service1.createPreview('sess_dur_1', {
      mode: 'reply_origin_topic',
      text: secretBody,
    });

    // Attempt 1 hits network timeout -> providerAttempted: true, outcomeUnknown: true
    await expect(service1.confirmSend('sess_dur_1', {
      confirmationToken: p1.confirmationToken,
      clientRequestId: p1.clientRequestId,
      payloadDigest: p1.payloadDigest,
    })).rejects.toMatchObject({
      code: 'lark_send_network',
      details: { providerAttempted: true, outcomeUnknown: true },
    });
    expect(h.wireCalls).toHaveLength(1);
    const firstUuid = h.wireCalls[0]!.uuid;
    expect(firstUuid).toMatch(/^bm1_[a-f0-9]{46}$/);
    expect(Buffer.byteLength(firstUuid, 'utf8')).toBe(50);

    // Inspect durable ledger on disk: ZERO sensitive body plaintext or tokens/secrets!
    const ledgerPath = join(h.dataDir, 'native-owner-send-ledger.json');
    expect(existsSync(ledgerPath)).toBe(true);
    const rawDisk = readFileSync(ledgerPath, 'utf8');
    expect(rawDisk).not.toContain(secretBody);
    expect(rawDisk).not.toContain('u-secret-live-token');
    expect(rawDisk).not.toContain('sec_top_secret');

    // Simulate daemon restart: brand-new service instance with empty RAM sharing the same dataDir.
    const service2 = h.buildService();

    // Path A: Re-previewing the EXACT same logical operation after restart reuses the EXACT clientRequestId!
    const p2 = await service2.createPreview('sess_dur_1', {
      mode: 'reply_origin_topic',
      text: secretBody,
    });
    expect(p2.clientRequestId).toBe(p1.clientRequestId);
    // Re-preview alone NEVER auto-sends.
    expect(h.wireCalls).toHaveLength(1);

    const res2 = await service2.confirmSend('sess_dur_1', {
      confirmationToken: p2.confirmationToken,
      clientRequestId: p2.clientRequestId,
      payloadDigest: p2.payloadDigest,
    });
    expect(res2.sent).toBe(true);
    expect(res2.replayed).toBe(false);
    expect(res2.messageId).toBe('om_recovered_reply_1');
    expect(h.wireCalls).toHaveLength(2);
    expect(h.wireCalls[1]!.uuid).toBe(firstUuid);

    // Once succeeded receipt is persisted, ANOTHER restart + original retry OR re-preview+confirm MUST NOT POST again!
    const service3 = h.buildService();
    const replayOrig = await service3.confirmSend('sess_dur_1', {
      confirmationToken: p1.confirmationToken,
      clientRequestId: p1.clientRequestId,
      payloadDigest: p1.payloadDigest,
    });
    expect(replayOrig.sent).toBe(true);
    expect(replayOrig.replayed).toBe(true);
    expect(replayOrig.messageId).toBe('om_recovered_reply_1');

    const p3 = await service3.createPreview('sess_dur_1', {
      mode: 'reply_origin_topic',
      text: secretBody,
    });
    expect(p3.clientRequestId).toBe(p1.clientRequestId);
    const replayRepreview = await service3.confirmSend('sess_dur_1', {
      confirmationToken: p3.confirmationToken,
      clientRequestId: p3.clientRequestId,
      payloadDigest: p3.payloadDigest,
    });
    expect(replayRepreview.sent).toBe(true);
    expect(replayRepreview.replayed).toBe(true);
    expect(replayRepreview.messageId).toBe('om_recovered_reply_1');
    expect(h.wireCalls).toHaveLength(2);
  });

  it('supports direct original-confirmation retry after restart when bodyText matches payloadDigest, and rejects tampered bodyText', async () => {
    let attempt = 0;
    const h = createHarness({
      onPost: async () => {
        attempt += 1;
        if (attempt === 1) throw new Error('socket hang up');
        return { status: 200, json: { code: 0, data: { message_id: 'om_orig_retry_ok' } } };
      },
    });
    const service1 = h.buildService();
    const body = 'Original retry body after daemon restart';
    const p1 = await service1.createPreview('sess_dur_1', {
      mode: 'reply_origin_topic',
      text: body,
    });
    await expect(service1.confirmSend('sess_dur_1', {
      confirmationToken: p1.confirmationToken,
      clientRequestId: p1.clientRequestId,
      payloadDigest: p1.payloadDigest,
    })).rejects.toMatchObject({ code: 'lark_send_network' });

    const service2 = h.buildService();
    // Tampered bodyText fails cryptographically against payloadDigest with ZERO POSTs.
    await expect(service2.confirmSend('sess_dur_1', {
      confirmationToken: p1.confirmationToken,
      clientRequestId: p1.clientRequestId,
      payloadDigest: p1.payloadDigest,
      bodyText: 'TAMPERED_BODY',
    })).rejects.toMatchObject({ code: 'confirmation_mismatch', status: 409 });
    expect(h.wireCalls).toHaveLength(1);

    // Omitting bodyText after restart fails safely with confirmation_repreview_required (0 POSTs)
    // while keeping the canonical clientRequestId preserved on disk.
    await expect(service2.confirmSend('sess_dur_1', {
      confirmationToken: p1.confirmationToken,
      clientRequestId: p1.clientRequestId,
      payloadDigest: p1.payloadDigest,
    })).rejects.toMatchObject({
      code: 'confirmation_repreview_required',
      status: 409,
      details: { providerAttempted: false, clientRequestId: p1.clientRequestId },
    });
    expect(h.wireCalls).toHaveLength(1);

    // Matching bodyText retries directly with the original confirmation ticket and exact same Feishu uuid!
    const retried = await service2.confirmSend('sess_dur_1', {
      confirmationToken: p1.confirmationToken,
      clientRequestId: p1.clientRequestId,
      payloadDigest: p1.payloadDigest,
      bodyText: p1.bodyText,
    });
    expect(retried.sent).toBe(true);
    expect(retried.messageId).toBe('om_orig_retry_ok');
    expect(h.wireCalls).toHaveLength(2);
    expect(h.wireCalls[1]!.uuid).toBe(h.wireCalls[0]!.uuid);
  });

  it('preserves exact Feishu uuid across restart for dispatch_group_bot on both private-bot and platform channels', async () => {
    for (const channel of ['private-bot', 'platform'] as const) {
      let attempt = 0;
      const h = createHarness({
        channel,
        onPost: async () => {
          attempt += 1;
          if (attempt === 1) throw new Error('timeout');
          return { status: 200, json: { code: 0, data: { message_id: `om_dispatch_${channel}_ok` } } };
        },
      });
      const service1 = h.buildService();
      const p1 = await service1.createPreview('sess_dur_1', {
        mode: 'dispatch_group_bot',
        text: `Dispatch on ${channel}`,
        targetBotId: 'ou_worker_bot_1',
        targetBotName: 'Reviewer Bot',
      });
      expect(p1.channel).toBe(channel);
      await expect(service1.confirmSend('sess_dur_1', {
        confirmationToken: p1.confirmationToken,
        clientRequestId: p1.clientRequestId,
        payloadDigest: p1.payloadDigest,
      })).rejects.toMatchObject({ code: 'lark_send_network' });

      const service2 = h.buildService();
      const p2 = await service2.createPreview('sess_dur_1', {
        mode: 'dispatch_group_bot',
        text: `Dispatch on ${channel}`,
        targetBotId: 'ou_worker_bot_1',
        targetBotName: 'Reviewer Bot',
      });
      expect(p2.clientRequestId).toBe(p1.clientRequestId);
      const res = await service2.confirmSend('sess_dur_1', {
        confirmationToken: p2.confirmationToken,
        clientRequestId: p2.clientRequestId,
        payloadDigest: p2.payloadDigest,
      });
      expect(res.sent).toBe(true);
      expect(h.wireCalls).toHaveLength(2);
      expect(h.wireCalls[1]!.uuid).toBe(h.wireCalls[0]!.uuid);
      expect(h.wireCalls[0]!.uuid).toMatch(/^bm1_[a-f0-9]{46}$/);
    }
  });

  it('prevents cross-instance concurrent duplicate sends via atomic pre-POST lock and recovers crashed in_flight after dead PID restart', async () => {
    let releaseFirstPost!: (v: { status: number; json: unknown }) => void;
    const h = createHarness();
    const alivePids = new Set<number>([2001, 2002]);
    const isPidAlive = (pid: number) => alivePids.has(pid);

    const serviceA = h.buildService({
      pid: 2001,
      isPidAlive,
      onPost: async () => new Promise(resolve => { releaseFirstPost = resolve; }),
    });
    const serviceB = h.buildService({
      pid: 2002,
      isPidAlive,
      onPost: async () => ({ status: 200, json: { code: 0, data: { message_id: 'om_from_B' } } }),
    });

    const pA = await serviceA.createPreview('sess_dur_1', {
      mode: 'reply_origin_topic',
      text: 'Cross instance race text',
    });
    const pB = await serviceB.createPreview('sess_dur_1', {
      mode: 'reply_origin_topic',
      text: 'Cross instance race text',
    });

    // Instance A starts POST (atomically claims in_flight on disk before POST).
    const promiseA = serviceA.confirmSend('sess_dur_1', {
      confirmationToken: pA.confirmationToken,
      clientRequestId: pA.clientRequestId,
      payloadDigest: pA.payloadDigest,
    });
    await new Promise(resolve => setTimeout(resolve, 15));
    expect(h.wireCalls).toHaveLength(1);

    // Instance B tries to send the same operation while Instance A is alive & in_flight -> blocked with 409 send_in_progress!
    await expect(serviceB.confirmSend('sess_dur_1', {
      confirmationToken: pB.confirmationToken,
      clientRequestId: pB.clientRequestId,
      payloadDigest: pB.payloadDigest,
    })).rejects.toMatchObject({ code: 'send_in_progress', status: 409 });
    expect(h.wireCalls).toHaveLength(1);

    // Now simulate Instance A crashing hard (PID 2001 dies while in_flight without settling!).
    alivePids.delete(2001);
    const serviceC = h.buildService({
      pid: 2003,
      isPidAlive,
      onPost: async () => ({ status: 200, json: { code: 0, data: { message_id: 'om_after_crash_recovery' } } }),
    });
    // Restarted Instance C recovers crashed in_flight as uncertain and reuses Instance A's exact clientRequestId & uuid!
    const pC = await serviceC.createPreview('sess_dur_1', {
      mode: 'reply_origin_topic',
      text: 'Cross instance race text',
    });
    expect(pC.clientRequestId).toBe(pA.clientRequestId);
    const resC = await serviceC.confirmSend('sess_dur_1', {
      confirmationToken: pC.confirmationToken,
      clientRequestId: pC.clientRequestId,
      payloadDigest: pC.payloadDigest,
    });
    expect(resC.sent).toBe(true);
    expect(resC.messageId).toBe('om_after_crash_recovery');
    expect(h.wireCalls).toHaveLength(2);
    expect(h.wireCalls[1]!.uuid).toBe(h.wireCalls[0]!.uuid);

    // Clean up unresolved promiseA so vitest exits cleanly.
    releaseFirstPost({ status: 500, json: { code: 999 } });
    await promiseA.catch(() => {});
  });

  it('fails closed without POSTing when durable pre-send ledger storage is unavailable or corrupt', async () => {
    const dir = makeTempDir();
    const blockingFile = join(dir, 'not-a-directory');
    writeFileSync(blockingFile, 'blocker', 'utf8');

    const h = createHarness({ dataDir: dir });
    const service = h.buildService({ ledgerDataDir: blockingFile });
    const p = await service.createPreview('sess_dur_1', {
      mode: 'reply_origin_topic',
      text: 'Should refuse when ledger unavailable',
    });
    await expect(service.confirmSend('sess_dur_1', {
      confirmationToken: p.confirmationToken,
      clientRequestId: p.clientRequestId,
      payloadDigest: p.payloadDigest,
    })).rejects.toMatchObject({ code: 'native_owner_send_ledger_unavailable', status: 503 });
    expect(h.wireCalls).toHaveLength(0);

    // Also fails closed when ledger JSON file is corrupted on disk (both fresh confirm and post-restart original retry).
    const corruptDir = makeTempDir();
    writeFileSync(join(corruptDir, 'native-owner-send-ledger.json'), '{corrupt-truncated-json', 'utf8');
    const serviceCorrupt = h.buildService({ ledgerDataDir: corruptDir });
    const pCorrupt = await serviceCorrupt.createPreview('sess_dur_1', {
      mode: 'reply_origin_topic',
      text: 'Should refuse on corrupt ledger',
    });
    await expect(serviceCorrupt.confirmSend('sess_dur_1', {
      confirmationToken: pCorrupt.confirmationToken,
      clientRequestId: pCorrupt.clientRequestId,
      payloadDigest: pCorrupt.payloadDigest,
    })).rejects.toMatchObject({ code: 'native_owner_send_ledger_unavailable', status: 503 });

    const serviceCorruptRestart = h.buildService({ ledgerDataDir: corruptDir });
    await expect(serviceCorruptRestart.confirmSend('sess_dur_1', {
      confirmationToken: pCorrupt.confirmationToken,
      clientRequestId: pCorrupt.clientRequestId,
      payloadDigest: pCorrupt.payloadDigest,
      bodyText: pCorrupt.bodyText,
    })).rejects.toMatchObject({ code: 'native_owner_send_ledger_unavailable', status: 503 });
    // Also fails closed when a single record inside ledger JSON is malformed or `succeeded` lacks messageId.
    const partialCorruptDir = makeTempDir();
    writeFileSync(join(partialCorruptDir, 'native-owner-send-ledger.json'), JSON.stringify({
      schemaVersion: 1,
      records: {
        nos_corrupt_1: {
          clientRequestId: 'nos_corrupt_1',
          state: 'succeeded',
        },
      },
    }), 'utf8');
    const servicePartialCorrupt = h.buildService({ ledgerDataDir: partialCorruptDir });
    const pPartial = await servicePartialCorrupt.createPreview('sess_dur_1', {
      mode: 'reply_origin_topic',
      text: 'Should refuse on partial record corruption',
    });
    await expect(servicePartialCorrupt.confirmSend('sess_dur_1', {
      confirmationToken: pPartial.confirmationToken,
      clientRequestId: pPartial.clientRequestId,
      payloadDigest: pPartial.payloadDigest,
    })).rejects.toMatchObject({ code: 'native_owner_send_ledger_unavailable', status: 503 });

    // Empty string ledgerDataDir also fails closed (only explicit null opts out in unit tests).
    const serviceEmptyDir = h.buildService({ ledgerDataDir: '' });
    const pEmpty = await serviceEmptyDir.createPreview('sess_dur_1', {
      mode: 'reply_origin_topic',
      text: 'Should refuse on empty ledgerDataDir',
    });
    await expect(serviceEmptyDir.confirmSend('sess_dur_1', {
      confirmationToken: pEmpty.confirmationToken,
      clientRequestId: pEmpty.clientRequestId,
      payloadDigest: pEmpty.payloadDigest,
    })).rejects.toMatchObject({ code: 'native_owner_send_ledger_unavailable', status: 503 });
    expect(h.wireCalls).toHaveLength(0);
  });

  it('does not let a stale pre-POST failure after lease expiry delete another instance uncertain record', async () => {
    const h = createHarness();
    const alivePids = new Set<number>([3001, 3002, 3003]);
    const isPidAlive = (pid: number) => alivePids.has(pid);
    let releaseStalledA!: (v: unknown) => void;

    const serviceA = h.buildService({
      pid: 3001,
      isPidAlive,
    });
    // Override sendPrivateBot on serviceA via a stalled pre-POST failure by advancing clock past 90s lease.
    const { NativeOwnerSendLedger } = await import('../src/services/native-owner-send-ledger.js');
    const ledger = new NativeOwnerSendLedger(h.dataDir, { isPidAlive });
    const pA = await serviceA.createPreview('sess_dur_1', {
      mode: 'reply_origin_topic',
      text: 'Lease handoff protection test',
    });
    const claimA = ledger.claimInFlight({
      tokenHash: 'a'.repeat(64),
      payloadDigest: pA.payloadDigest,
      ticketExpiresAt: pA.expiresAt,
      clientRequestId: pA.clientRequestId,
      providerUuid: `bm1_${'1'.repeat(46)}`,
      operationKey: 'b'.repeat(64),
      appId: 'cli_sender_bot',
      sessionId: 'sess_dur_1',
      ownerOpenId: 'ou_owner_a',
      ownerUnionId: 'on_owner_a',
      authEpoch: 1,
      channel: 'private-bot',
      mode: 'reply_origin_topic',
      chatId: 'oc_regular_group',
      chatMode: 'group',
      originRootMessageId: 'om_origin_root_1',
      createdAt: h.now(),
      retentionExpiresAt: h.now() + 10 * 60_000,
      pid: 3001,
      instanceId: 'inst_A',
    }, h.now());
    expect(claimA.status).toBe('claimed');

    // Advance past 90s lease -> Instance B claims & settles uncertain (inFlightOwner becomes undefined).
    h.advanceClock(91_000);
    const claimB = ledger.claimInFlight({
      tokenHash: 'c'.repeat(64),
      payloadDigest: pA.payloadDigest,
      ticketExpiresAt: pA.expiresAt,
      clientRequestId: pA.clientRequestId,
      providerUuid: `bm1_${'1'.repeat(46)}`,
      operationKey: 'b'.repeat(64),
      appId: 'cli_sender_bot',
      sessionId: 'sess_dur_1',
      ownerOpenId: 'ou_owner_a',
      ownerUnionId: 'on_owner_a',
      authEpoch: 1,
      channel: 'private-bot',
      mode: 'reply_origin_topic',
      chatId: 'oc_regular_group',
      chatMode: 'group',
      originRootMessageId: 'om_origin_root_1',
      createdAt: h.now(),
      retentionExpiresAt: h.now() + 10 * 60_000,
      pid: 3002,
      instanceId: 'inst_B',
    }, h.now());
    expect(claimB.status).toBe('claimed');
    ledger.settleUncertain(pA.clientRequestId, 'inst_B', h.now());

    // Now stale Instance A finishes pre-POST with failure and calls releaseNotDelivered('none') -> MUST NOT delete B's uncertain record!
    ledger.releaseNotDelivered(pA.clientRequestId, 'a'.repeat(64), 'inst_A', 'none', false, h.now() + 100);
    const survived = ledger.findActiveByOperation('b'.repeat(64), h.now() + 200);
    expect(survived).toBeDefined();
    expect(survived!.state).toBe('uncertain');
    expect(survived!.clientRequestId).toBe(pA.clientRequestId);
    void releaseStalledA;
  });

  it('never reuses request key or authorization when body/target changes, switch turns off, or owner changes after restart', async () => {
    const h = createHarness({
      onPost: async () => { throw new Error('timeout'); },
    });
    const service1 = h.buildService();
    const p1 = await service1.createPreview('sess_dur_1', {
      mode: 'dispatch_group_bot',
      text: 'Original body',
      targetBotId: 'ou_worker_bot_1',
      targetBotName: 'Reviewer Bot',
    });
    await expect(service1.confirmSend('sess_dur_1', {
      confirmationToken: p1.confirmationToken,
      clientRequestId: p1.clientRequestId,
      payloadDigest: p1.payloadDigest,
    })).rejects.toMatchObject({ code: 'lark_send_network' });

    const service2 = h.buildService();
    // Modified body -> distinct clientRequestId
    const pDiffBody = await service2.createPreview('sess_dur_1', {
      mode: 'dispatch_group_bot',
      text: 'Modified body',
      targetBotId: 'ou_worker_bot_1',
      targetBotName: 'Reviewer Bot',
    });
    expect(pDiffBody.clientRequestId).not.toBe(p1.clientRequestId);

    // Different target Bot -> distinct clientRequestId
    const pDiffTarget = await service2.createPreview('sess_dur_1', {
      mode: 'dispatch_group_bot',
      text: 'Original body',
      targetBotId: 'ou_worker_bot_2',
      targetBotName: 'Deploy Bot',
    });
    expect(pDiffTarget.clientRequestId).not.toBe(p1.clientRequestId);

    // Switch turned OFF -> retry of original confirmation ticket is refused with 403 and ZERO POSTs
    h.setBot({ nativeOwnerSendEnabled: false });
    await expect(service2.confirmSend('sess_dur_1', {
      confirmationToken: p1.confirmationToken,
      clientRequestId: p1.clientRequestId,
      payloadDigest: p1.payloadDigest,
      bodyText: p1.bodyText,
    })).rejects.toMatchObject({ code: 'native_owner_send_disabled', status: 403 });
    expect(h.wireCalls).toHaveLength(1);

    // Owner switched or auth revoked after restart -> uncertain retry refused with 0 POSTs.
    const hOwner = createHarness({ onPost: async () => { throw new Error('timeout'); } });
    const sOwner1 = hOwner.buildService();
    const pOwner = await sOwner1.createPreview('sess_dur_1', {
      mode: 'reply_origin_topic',
      text: 'Owner binding across restart',
    });
    await expect(sOwner1.confirmSend('sess_dur_1', {
      confirmationToken: pOwner.confirmationToken,
      clientRequestId: pOwner.clientRequestId,
      payloadDigest: pOwner.payloadDigest,
    })).rejects.toMatchObject({ code: 'lark_send_network' });
    hOwner.setOwner({ state: 'resolved', openId: 'ou_other_owner', unionId: 'on_other_owner' });
    const sOwner2 = hOwner.buildService();
    await expect(sOwner2.confirmSend('sess_dur_1', {
      confirmationToken: pOwner.confirmationToken,
      clientRequestId: pOwner.clientRequestId,
      payloadDigest: pOwner.payloadDigest,
      bodyText: pOwner.bodyText,
    })).rejects.toMatchObject({ code: 'owner_changed', status: 409 });
    expect(hOwner.wireCalls).toHaveLength(1);
  });
});

describe('P2: uncertain confirmation 10-minute retention boundary (consistent with/without prior sweep, never extended by retry or restart)', () => {
  const TEN_MIN_MS = 10 * 60_000;

  it.each([
    { label: 'without prior sweep', triggerOtherSweep: false },
    { label: 'after another call triggered sweep', triggerOtherSweep: true },
  ])('rejects uncertain ticket after 10 minutes BEFORE provider send and allows before/at 10 minutes ($label)', async ({ triggerOtherSweep }) => {
    // 1. Before 10 minutes (599,999ms) -> allowed, reuses same uuid.
    {
      let attempt = 0;
      const h = createHarness({
        onPost: async () => {
          attempt += 1;
          if (attempt === 1) throw new Error('timeout');
          return { status: 200, json: { code: 0, data: { message_id: 'om_before_10m' } } };
        },
      });
      const service = h.buildService();
      const p = await service.createPreview('sess_dur_1', { mode: 'reply_origin_topic', text: 'before 10m' });
      await expect(service.confirmSend('sess_dur_1', {
        confirmationToken: p.confirmationToken,
        clientRequestId: p.clientRequestId,
        payloadDigest: p.payloadDigest,
      })).rejects.toMatchObject({ code: 'lark_send_network' });

      h.advanceClock(TEN_MIN_MS - 1);
      if (triggerOtherSweep) {
        await service.confirmSend('sess_dur_1', {
          confirmationToken: 'f'.repeat(64),
          clientRequestId: 'nos_other',
          payloadDigest: 'e'.repeat(64),
        }).catch(() => {});
      }

      const res = await service.confirmSend('sess_dur_1', {
        confirmationToken: p.confirmationToken,
        clientRequestId: p.clientRequestId,
        payloadDigest: p.payloadDigest,
      });
      expect(res.sent).toBe(true);
      expect(h.wireCalls).toHaveLength(2);
      expect(h.wireCalls[1]!.uuid).toBe(h.wireCalls[0]!.uuid);
    }

    // 2. Exactly at 10 minutes (600,000ms) -> allowed (consistent in both paths), reuses same uuid.
    {
      let attempt = 0;
      const h = createHarness({
        onPost: async () => {
          attempt += 1;
          if (attempt === 1) throw new Error('timeout');
          return { status: 200, json: { code: 0, data: { message_id: 'om_exact_10m' } } };
        },
      });
      const service = h.buildService();
      const p = await service.createPreview('sess_dur_1', { mode: 'reply_origin_topic', text: 'exact 10m' });
      await expect(service.confirmSend('sess_dur_1', {
        confirmationToken: p.confirmationToken,
        clientRequestId: p.clientRequestId,
        payloadDigest: p.payloadDigest,
      })).rejects.toMatchObject({ code: 'lark_send_network' });

      h.advanceClock(TEN_MIN_MS);
      if (triggerOtherSweep) {
        await service.confirmSend('sess_dur_1', {
          confirmationToken: 'f'.repeat(64),
          clientRequestId: 'nos_other',
          payloadDigest: 'e'.repeat(64),
        }).catch(() => {});
      }

      const res = await service.confirmSend('sess_dur_1', {
        confirmationToken: p.confirmationToken,
        clientRequestId: p.clientRequestId,
        payloadDigest: p.payloadDigest,
      });
      expect(res.sent).toBe(true);
      expect(h.wireCalls).toHaveLength(2);
      expect(h.wireCalls[1]!.uuid).toBe(h.wireCalls[0]!.uuid);
    }

    // 3. Past 10 minutes (600,001ms) -> REJECTED BEFORE PROVIDER SEND (0 second POSTs!) with identical status & code!
    {
      const h = createHarness({
        onPost: async () => { throw new Error('timeout'); },
      });
      const service = h.buildService();
      const p = await service.createPreview('sess_dur_1', { mode: 'reply_origin_topic', text: 'after 10m' });
      await expect(service.confirmSend('sess_dur_1', {
        confirmationToken: p.confirmationToken,
        clientRequestId: p.clientRequestId,
        payloadDigest: p.payloadDigest,
      })).rejects.toMatchObject({ code: 'lark_send_network' });
      expect(h.wireCalls).toHaveLength(1);

      h.advanceClock(TEN_MIN_MS + 1);
      if (triggerOtherSweep) {
        await service.confirmSend('sess_dur_1', {
          confirmationToken: 'f'.repeat(64),
          clientRequestId: 'nos_other',
          payloadDigest: 'e'.repeat(64),
        }).catch(() => {});
      }

      await expect(service.confirmSend('sess_dur_1', {
        confirmationToken: p.confirmationToken,
        clientRequestId: p.clientRequestId,
        payloadDigest: p.payloadDigest,
      })).rejects.toMatchObject({
        code: 'confirmation_not_found',
        status: 409,
        details: { providerAttempted: false },
      });
      expect(h.wireCalls).toHaveLength(1);
    }
  });

  it('never extends the 10-minute retention window via intermediate retries, daemon restart, or re-preview, and prunes expired ledger entries', async () => {
    const h = createHarness({
      onPost: async () => { throw new Error('timeout'); },
    });
    const service1 = h.buildService();
    const p1 = await service1.createPreview('sess_dur_1', {
      mode: 'reply_origin_topic',
      text: 'Window must not extend',
    });
    // t = 0: first uncertain attempt
    await expect(service1.confirmSend('sess_dur_1', {
      confirmationToken: p1.confirmationToken,
      clientRequestId: p1.clientRequestId,
      payloadDigest: p1.payloadDigest,
    })).rejects.toMatchObject({ code: 'lark_send_network' });
    expect(h.wireCalls).toHaveLength(1);

    // t = 5 min: intermediate retry also fails uncertain
    h.advanceClock(5 * 60_000);
    await expect(service1.confirmSend('sess_dur_1', {
      confirmationToken: p1.confirmationToken,
      clientRequestId: p1.clientRequestId,
      payloadDigest: p1.payloadDigest,
    })).rejects.toMatchObject({ code: 'lark_send_network' });
    expect(h.wireCalls).toHaveLength(2);
    expect(h.wireCalls[1]!.uuid).toBe(h.wireCalls[0]!.uuid);

    // t = 9 min: daemon restarts and user re-previews same operation
    h.advanceClock(4 * 60_000);
    const service2 = h.buildService();
    const p2 = await service2.createPreview('sess_dur_1', {
      mode: 'reply_origin_topic',
      text: 'Window must not extend',
    });
    expect(p2.clientRequestId).toBe(p1.clientRequestId);
    // Preview expiry must be clamped to the original 10-minute retention deadline!
    expect(p2.expiresAt).toBeLessThanOrEqual(p1.expiresAt - 2 * 60_000 + TEN_MIN_MS);

    // t = 10 min + 1ms from original t = 0 (only 5 min since retry, only 1 min since restart & re-preview!)
    h.advanceClock(60_001);
    await expect(service2.confirmSend('sess_dur_1', {
      confirmationToken: p1.confirmationToken,
      clientRequestId: p1.clientRequestId,
      payloadDigest: p1.payloadDigest,
      bodyText: p1.bodyText,
    })).rejects.toMatchObject({
      code: 'confirmation_not_found',
      status: 409,
      details: { providerAttempted: false },
    });
    await expect(service2.confirmSend('sess_dur_1', {
      confirmationToken: p2.confirmationToken,
      clientRequestId: p2.clientRequestId,
      payloadDigest: p2.payloadDigest,
    })).rejects.toMatchObject({
      status: 409,
      details: { providerAttempted: false },
    });
    expect(h.wireCalls).toHaveLength(2);

    // Trigger ledger pruning via a new preview and verify expired records are cleaned up from disk.
    const pFresh = await service2.createPreview('sess_dur_1', {
      mode: 'reply_origin_topic',
      text: 'Window must not extend',
    });
    expect(pFresh.clientRequestId).not.toBe(p1.clientRequestId);
    const ledgerRaw = readFileSync(join(h.dataDir, 'native-owner-send-ledger.json'), 'utf8');
    expect(ledgerRaw).not.toContain(p1.clientRequestId);
  });
});
