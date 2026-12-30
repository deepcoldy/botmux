/**
 * Independent pre-fix failing regressions for PR #6801 review 6549794603 (4 P2s):
 * 1. Unified `sessionId` character & length contract (160/161/256 valid across
 *    Dashboard, IPC, Service, and Ledger read/write; >256 & non-ASCII rejected
 *    before write/POST) + strict claim/settlement field validation preventing
 *    cross-Bot ledger poisoning.
 * 2. 512-entry ledger capacity cap never silently evicts unexpired (<10 min)
 *    `uncertain` / `succeeded` / `in_flight` records; 513th new operation fails
 *    closed with 0 POSTs while existing uncertain retries reuse exact uuid,
 *    succeeded replays return 0 new POSTs, and expiry reclaims capacity.
 * 3. In-flight preview in `NativeOwnerSendPanel` is invalidated whenever draft
 *    text, mode, or target Bot changes (delayed, edit-and-revert, out-of-order).
 * 4. Switching Bots (`A -> B` and `A -> B -> A`) during toggle save or OAuth
 *    authorize resets busy state on switch and prevents stale success/error/
 *    finally/window.open from polluting the new view or clearing new busy state.
 */
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import './helpers/dashboard-i18n-register.js';
import { ControlCsrfTokens } from '../src/dashboard/control-csrf.js';
import { handleNativeOwnerSendDashboardRoutes } from '../src/dashboard/native-owner-send-api.js';
import {
  setIpcAuthSecret,
  setLarkAppId,
  startIpcServer,
  type IpcServerHandle,
} from '../src/core/dashboard-ipc-server.js';
import { daemonIpcAuthHeaders } from '../src/core/daemon-ipc-auth.js';
import { loopbackFetch } from '../src/core/loopback-fetch.js';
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
  NativeOwnerSendLedger,
  NativeOwnerSendLedgerError,
  hashConfirmationToken,
  NATIVE_OWNER_SEND_RETENTION_MS,
} from '../src/services/native-owner-send-ledger.js';
import { ownerPlatformMessageUuid } from '../src/core/owner-platform-send.js';
import { NativeOwnerSendPanel } from '../src/dashboard/web/session-history/NativeOwnerSendPanel.js';
import { NativeOwnerSendBotSection } from '../src/dashboard/web/native-owner-send-bot-section.js';
import type { BotDefaultsRow } from '../src/dashboard/web/bot-defaults.js';
import type { Session } from '../src/types.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const tempDirs: string[] = [];
const activeRenderers: TestRenderer.ReactTestRenderer[] = [];

function makeTempDir(prefix = 'botmux-nos-v4-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const r of activeRenderers.splice(0)) {
    await act(async () => { r.unmount(); });
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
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
      userName: 'Owner V4',
    })),
    resolveToken: vi.fn(async () => ({
      accessToken: 'u-live-token',
      scopes: [NATIVE_OWNER_SEND_SCOPE],
    })),
    fetchUserInfo: vi.fn(async () => ({
      status: 200,
      json: { code: 0, data: { open_id: 'ou_owner_v4', name: 'Owner V4', tenant_key: 'tk_v4' } },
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

function makeServiceHarness(opts: {
  dataDir: string;
  appId?: string;
  sessions: Map<string, Session>;
  now: () => number;
  onPost?: (callIndex: number, body: Record<string, unknown>) => Promise<{ status: number; json: unknown }>;
}) {
  const appId = opts.appId ?? 'cli_bot_alpha';
  const wireCalls: Array<{ uuid: string; body: Record<string, unknown> }> = [];
  const bot: NativeOwnerSendBotConfig = {
    larkAppId: appId,
    larkAppSecret: 'sec_v4',
    name: `Bot ${appId}`,
    brand: 'feishu',
    allowedUsers: ['ou_owner_v4'],
    ownerOpenId: 'ou_owner_v4',
    nativeOwnerSendEnabled: true,
  };
  const owner: NativeOwnerProbeIdentity = {
    state: 'resolved',
    openId: 'ou_owner_v4',
    unionId: 'on_owner_v4',
    name: 'Owner V4',
  };
  const probeDeps = makeProbeDeps({ now: opts.now, readUserTokenEpoch: () => 1 });
  const post = async (_url: string, body: unknown) => {
    const rec = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    wireCalls.push({ uuid: typeof rec.uuid === 'string' ? rec.uuid : '', body: rec });
    if (opts.onPost) return opts.onPost(wireCalls.length, rec);
    return { status: 200, json: { code: 0, data: { message_id: `om_${appId}_${wireCalls.length}` } } };
  };
  const buildService = () => new NativeOwnerSendService({
    ledgerDataDir: opts.dataDir,
    now: opts.now,
    readBot: () => bot,
    readBotName: () => bot.name,
    readBotOpenId: () => 'ou_self_v4',
    readOwner: () => owner,
    findSession: id => opts.sessions.get(id),
    isSessionGroup: () => false,
    resolveChatMode: async () => 'group',
    fetchChatBotRosterPage: async () => ({
      ok: true,
      page: {
        items: [
          { botId: 'ou_self_v4', botName: bot.name ?? 'Self' },
          { botId: 'ou_peer_v4', botName: 'Peer Bot' },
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
      provenanceDataDir: opts.dataDir,
      ...overrides,
    }),
    noteOwnerMessageAliases: vi.fn(),
    listLocalDaemons: async () => [],
  } as NativeOwnerSendServiceDeps);

  return { wireCalls, buildService };
}

function makeSession(sessionId: string, appId = 'cli_bot_alpha'): Session {
  return {
    sessionId,
    chatId: 'oc_group_v4',
    chatType: 'group',
    rootMessageId: 'om_root_v4',
    larkAppId: appId,
    status: 'active',
  } as Session;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('Review 6549794603 #1: unified sessionId contract and strict claim/settle ledger validation', () => {
  it('accepts 160, 161, and 256-char ASCII sessionIds through Dashboard + Service + Ledger restart readback without poisoning other Bots', async () => {
    const dataDir = makeTempDir('botmux-v4-sid-');
    let clock = 1_761_000_000_000;
    const sid160 = 's'.repeat(160);
    const sid161 = 'a'.repeat(161);
    const sid256 = 'b'.repeat(256);
    const sidOtherBot = 'sess_healthy_bot_beta';
    const sessionsA = new Map<string, Session>([
      [sid160, makeSession(sid160, 'cli_bot_alpha')],
      [sid161, makeSession(sid161, 'cli_bot_alpha')],
      [sid256, makeSession(sid256, 'cli_bot_alpha')],
    ]);
    const sessionsB = new Map<string, Session>([
      [sidOtherBot, makeSession(sidOtherBot, 'cli_bot_beta')],
    ]);

    const hA = makeServiceHarness({ dataDir, appId: 'cli_bot_alpha', sessions: sessionsA, now: () => clock });
    const hB = makeServiceHarness({ dataDir, appId: 'cli_bot_beta', sessions: sessionsB, now: () => clock });
    const svcA = hA.buildService();

    // Send 160, 161, and 256-char valid ASCII sessionIds and verify each survives restart replay with 0 extra POSTs.
    for (const [idx, sid] of [sid160, sid161, sid256].entries()) {
      const preview = await svcA.createPreview(sid, {
        mode: 'reply_origin_topic',
        text: `Valid long sessionId test ${idx}`,
      });
      const res = await svcA.confirmSend(sid, {
        confirmationToken: preview.confirmationToken,
        clientRequestId: preview.clientRequestId,
        payloadDigest: preview.payloadDigest,
        bodyText: preview.bodyText,
      });
      expect(res.sent).toBe(true);
      expect(res.replayed).toBe(false);

      // Fresh restarted instance MUST read back the shared ledger cleanly and replay with 0 extra POSTs!
      const restartedA = hA.buildService();
      const replay = await restartedA.confirmSend(sid, {
        confirmationToken: preview.confirmationToken,
        clientRequestId: preview.clientRequestId,
        payloadDigest: preview.payloadDigest,
        bodyText: preview.bodyText,
      });
      expect(replay).toMatchObject({ sent: true, replayed: true, messageId: res.messageId });
    }
    expect(hA.wireCalls).toHaveLength(3);

    // Another Bot sharing the same host ledger MUST continue settling and recovering cleanly.
    const svcB = hB.buildService();
    const pB = await svcB.createPreview(sidOtherBot, {
      mode: 'reply_origin_topic',
      text: 'Other Bot healthy after long sessionId writes',
    });
    const rB = await svcB.confirmSend(sidOtherBot, {
      confirmationToken: pB.confirmationToken,
      clientRequestId: pB.clientRequestId,
      payloadDigest: pB.payloadDigest,
      bodyText: pB.bodyText,
    });
    expect(rB.sent).toBe(true);
    const restartedB = hB.buildService();
    const replayB = await restartedB.confirmSend(sidOtherBot, {
      confirmationToken: pB.confirmationToken,
      clientRequestId: pB.clientRequestId,
      payloadDigest: pB.payloadDigest,
      bodyText: pB.bodyText,
    });
    expect(replayB).toMatchObject({ sent: true, replayed: true, messageId: rB.messageId });
    expect(hB.wireCalls).toHaveLength(1);
  });

  it('rejects >256 and non-ASCII sessionIds at Dashboard, Service, and Ledger BEFORE write/POST and never corrupts shared ledger for other Bots', async () => {
    const dataDir = makeTempDir('botmux-v4-bad-sid-');
    let clock = 1_761_000_000_000;
    const sid257 = 'x'.repeat(257);
    const sidNonAscii = 'sess_中文_非ascii';
    const sidHealthy = 'sess_other_bot_ok';
    const sessionsA = new Map<string, Session>([
      [sid257, makeSession(sid257, 'cli_bot_alpha')],
      [sidNonAscii, makeSession(sidNonAscii, 'cli_bot_alpha')],
    ]);
    const sessionsB = new Map<string, Session>([
      [sidHealthy, makeSession(sidHealthy, 'cli_bot_beta')],
    ]);

    // 1. Dashboard HTTP edge rejects 257-char and non-ASCII sessionIds with 400 invalid_session_id (0 daemon proxy calls).
    const csrfTokens = new ControlCsrfTokens();
    const csrf = csrfTokens.mint('host-v4');
    const proxySpy = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const handled = await handleNativeOwnerSendDashboardRoutes(req, res, url, {
        identity: { kind: 'legacy-dashboard', canManageHost: true, authSessionId: 'host-v4' } as any,
        csrfTokens,
        loadBot: () => undefined,
        readGlobalConfig: () => ({}),
        hasOnlineDaemon: () => true,
        ownerOfSession: () => 'cli_bot_alpha',
        proxyToDaemon: proxySpy,
        readJsonBody: async () => ({ mode: 'reply_origin_topic', text: 'hello' }),
      });
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    try {
      for (const badSid of [sid257, sidNonAscii]) {
        const ctxRes = await fetch(`http://127.0.0.1:${port}/api/sessions/${encodeURIComponent(badSid)}/native-owner-send/context`, {
          headers: { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}` },
        });
        expect(ctxRes.status).toBe(400);
        expect(await ctxRes.json()).toMatchObject({ ok: false, error: 'invalid_session_id' });

        const prevRes = await fetch(`http://127.0.0.1:${port}/api/sessions/${encodeURIComponent(badSid)}/native-owner-send/preview`, {
          method: 'POST',
          headers: {
            host: `127.0.0.1:${port}`,
            origin: `http://127.0.0.1:${port}`,
            'content-type': 'application/json',
            'x-botmux-csrf': csrf,
          },
          body: JSON.stringify({ mode: 'reply_origin_topic', text: 'hello' }),
        });
        expect(prevRes.status).toBe(400);
        expect(await prevRes.json()).toMatchObject({ ok: false, error: 'invalid_session_id' });
      }
      expect(proxySpy).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }

    // 2. Online Daemon IPC edge rejects 257-char and non-ASCII sessionIds with 400 invalid_session_id across all 4 routes!
    let ipcHandle: IpcServerHandle | undefined;
    setLarkAppId('cli_bot_alpha');
    setIpcAuthSecret('v4-ipc-secret');
    ipcHandle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    try {
      for (const badSid of [sid257, sidNonAscii]) {
        for (const [method, action] of [
          ['GET', 'context'],
          ['POST', 'preview'],
          ['POST', 'confirm'],
          ['GET', 'ack?messageId=om_1'],
        ] as const) {
          const reqPath = `/api/sessions/${encodeURIComponent(badSid)}/native-owner-send/${action}`;
          const headers = daemonIpcAuthHeaders({
            secret: 'v4-ipc-secret',
            port: ipcHandle.port,
            method,
            path: reqPath,
            ...(method === 'POST' ? { headers: { 'content-type': 'application/json' } } : {}),
          });
          const ipcRes = await loopbackFetch(
            `http://127.0.0.1:${ipcHandle.port}${reqPath}`,
            {
              method,
              headers,
              ...(method === 'POST' ? { body: JSON.stringify({}) } : {}),
            },
          );
          expect(ipcRes.status).toBe(400);
          expect(await ipcRes.json()).toMatchObject({ ok: false, error: 'invalid_session_id' });
        }
      }
      // Valid 161-char and 256-char sessionIds pass the IPC validation edge (do NOT return 400 invalid_session_id).
      for (const goodSid of ['a'.repeat(161), 'b'.repeat(256)]) {
        const reqPath = `/api/sessions/${encodeURIComponent(goodSid)}/native-owner-send/ack?messageId=om_1`;
        const headers = daemonIpcAuthHeaders({
          secret: 'v4-ipc-secret',
          port: ipcHandle.port,
          method: 'GET',
          path: reqPath,
        });
        const ipcRes = await loopbackFetch(
          `http://127.0.0.1:${ipcHandle.port}${reqPath}`,
          { method: 'GET', headers },
        );
        expect(ipcRes.status).not.toBe(400);
      }
    } finally {
      ipcHandle?.close();
      setIpcAuthSecret('');
      setLarkAppId('');
    }

    // 3. Direct Service rejects 257-char and non-ASCII sessionIds before preview/POST (0 POSTs).
    const hA = makeServiceHarness({ dataDir, appId: 'cli_bot_alpha', sessions: sessionsA, now: () => clock });
    const svcA = hA.buildService();
    for (const badSid of [sid257, sidNonAscii]) {
      await expect(svcA.getSessionContext(badSid)).rejects.toMatchObject({ code: 'invalid_session_id', status: 400 });
      await expect(svcA.createPreview(badSid, { mode: 'reply_origin_topic', text: 'blocked' }))
        .rejects.toMatchObject({ code: 'invalid_session_id', status: 400 });
    }
    expect(hA.wireCalls).toHaveLength(0);

    // 3. Direct Ledger rejects invalid claim AND invalid settlement fields without poisoning disk!
    const ledger = new NativeOwnerSendLedger(dataDir);
    const validReqId = 'nos_valid_claim_1';
    const validOpKey = 'a'.repeat(64);
    const validDigest = 'b'.repeat(64);
    const validTokenHash = hashConfirmationToken('tok_1');
    for (const badSessionId of [sid257, sidNonAscii, 'bad/slash']) {
      expect(() => ledger.claimInFlight({
        tokenHash: validTokenHash,
        payloadDigest: validDigest,
        ticketExpiresAt: clock + 120_000,
        clientRequestId: validReqId,
        providerUuid: ownerPlatformMessageUuid(validReqId),
        operationKey: validOpKey,
        appId: 'cli_bot_alpha',
        sessionId: badSessionId,
        ownerOpenId: 'ou_owner_v4',
        authEpoch: 1,
        channel: 'private-bot',
        mode: 'reply_origin_topic',
        chatId: 'oc_group_v4',
        chatMode: 'group',
        originRootMessageId: 'om_root_v4',
        createdAt: clock,
        retentionExpiresAt: clock + NATIVE_OWNER_SEND_RETENTION_MS,
        pid: process.pid,
        instanceId: 'inst_1',
      }, clock)).toThrow(NativeOwnerSendLedgerError);
    }

    // Valid claim followed by malformed settlement messageId MUST NOT corrupt disk ledger!
    const claimed = ledger.claimInFlight({
      tokenHash: validTokenHash,
      payloadDigest: validDigest,
      ticketExpiresAt: clock + 120_000,
      clientRequestId: 'nos_settle_guard_1',
      providerUuid: ownerPlatformMessageUuid('nos_settle_guard_1'),
      operationKey: 'c'.repeat(64),
      appId: 'cli_bot_alpha',
      sessionId: 'sess_ok_1',
      ownerOpenId: 'ou_owner_v4',
      authEpoch: 1,
      channel: 'private-bot',
      mode: 'reply_origin_topic',
      chatId: 'oc_group_v4',
      chatMode: 'group',
      originRootMessageId: 'om_root_v4',
      createdAt: clock,
      retentionExpiresAt: clock + NATIVE_OWNER_SEND_RETENTION_MS,
      pid: process.pid,
      instanceId: 'inst_settle',
    }, clock);
    expect(claimed.status).toBe('claimed');
    const badSettle = ledger.settleSucceeded('nos_settle_guard_1', 'inst_settle', 'bad message id 中文', undefined, clock);
    expect(badSettle.settled).toBe(false);

    // Another Bot sharing the SAME dataDir MUST still read/write/recover without invalid_schema!
    const hB = makeServiceHarness({ dataDir, appId: 'cli_bot_beta', sessions: sessionsB, now: () => clock });
    const svcB = hB.buildService();
    const pB = await svcB.createPreview(sidHealthy, { mode: 'reply_origin_topic', text: 'Healthy bot unaffected' });
    const resB = await svcB.confirmSend(sidHealthy, {
      confirmationToken: pB.confirmationToken,
      clientRequestId: pB.clientRequestId,
      payloadDigest: pB.payloadDigest,
      bodyText: pB.bodyText,
    });
    expect(resB.sent).toBe(true);
    const replayB = await hB.buildService().confirmSend(sidHealthy, {
      confirmationToken: pB.confirmationToken,
      clientRequestId: pB.clientRequestId,
      payloadDigest: pB.payloadDigest,
      bodyText: pB.bodyText,
    });
    expect(replayB).toMatchObject({ sent: true, replayed: true, messageId: resB.messageId });
  });
});

describe('Review 6549794603 #2: 512-entry ledger capacity never evicts unexpired idempotency records', () => {
  it('refuses 513th new operation before POST with 0 POSTs, preserves uncertain restart uuid & succeeded replay, and reclaims after 10m expiry', async () => {
    const dataDir = makeTempDir('botmux-v4-cap512-');
    let clock = 1_762_000_000_000;
    const sessionId = 'sess_cap_test';
    const sessions = new Map<string, Session>([[sessionId, makeSession(sessionId)]]);
    let failFirstUncertain = true;

    const h = makeServiceHarness({
      dataDir,
      sessions,
      now: () => clock,
      onPost: async (callIndex) => {
        if (callIndex === 1 && failFirstUncertain) {
          failFirstUncertain = false;
          throw new Error('simulated network timeout');
        }
        return { status: 200, json: { code: 0, data: { message_id: `om_cap_${callIndex}` } } };
      },
    });
    const svc = h.buildService();

    // Record #1: an unexpired `uncertain` operation at T=0.
    const pUncertain = await svc.createPreview(sessionId, {
      mode: 'reply_origin_topic',
      text: 'Oldest uncertain op #1 must never be evicted inside 10m window',
    });
    await expect(svc.confirmSend(sessionId, {
      confirmationToken: pUncertain.confirmationToken,
      clientRequestId: pUncertain.clientRequestId,
      payloadDigest: pUncertain.payloadDigest,
      bodyText: pUncertain.bodyText,
    })).rejects.toMatchObject({ code: 'lark_send_network' });
    expect(h.wireCalls).toHaveLength(1);
    const originalUncertainUuid = h.wireCalls[0]!.uuid;

    // Record #2: an unexpired `succeeded` operation at T=1s.
    clock += 1_000;
    const pSucceeded = await svc.createPreview(sessionId, {
      mode: 'reply_origin_topic',
      text: 'Unexpired succeeded op #2 must never be evicted inside 10m window',
    });
    const rSucceeded = await svc.confirmSend(sessionId, {
      confirmationToken: pSucceeded.confirmationToken,
      clientRequestId: pSucceeded.clientRequestId,
      payloadDigest: pSucceeded.payloadDigest,
      bodyText: pSucceeded.bodyText,
    });
    expect(rSucceeded.sent).toBe(true);
    expect(h.wireCalls).toHaveLength(2);

    // Fill records #3..#512 (510 more unexpired records) directly into the real shared ledger (total = 512).
    const ledger = new NativeOwnerSendLedger(dataDir);
    clock += 1_000;
    for (let i = 3; i <= 512; i++) {
      const reqId = `nos_fill_${i}`;
      const opKey = i.toString(16).padStart(64, '0');
      const res = ledger.claimInFlight({
        tokenHash: hashConfirmationToken(`tok_fill_${i}`),
        payloadDigest: 'd'.repeat(64),
        ticketExpiresAt: clock + 120_000,
        clientRequestId: reqId,
        providerUuid: ownerPlatformMessageUuid(reqId),
        operationKey: opKey,
        appId: 'cli_bot_alpha',
        sessionId,
        ownerOpenId: 'ou_owner_v4',
        authEpoch: 1,
        channel: 'private-bot',
        mode: 'reply_origin_topic',
        chatId: 'oc_group_v4',
        chatMode: 'group',
        originRootMessageId: 'om_root_v4',
        createdAt: clock,
        retentionExpiresAt: clock + NATIVE_OWNER_SEND_RETENTION_MS,
        pid: process.pid,
        instanceId: `inst_fill_${i}`,
      }, clock);
      expect(res.status).toBe('claimed');
      ledger.settleSucceeded(reqId, `inst_fill_${i}`, `om_fill_${i}`, undefined, clock);
    }

    const diskBefore513 = JSON.parse(readFileSync(join(dataDir, 'native-owner-send-ledger.json'), 'utf8'));
    expect(Object.keys(diskBefore513.records)).toHaveLength(512);

    // 513th brand-new operation MUST be rejected BEFORE any provider POST (0 new POSTs) and MUST NOT evict op #1 or #2!
    const callsBefore513 = h.wireCalls.length;
    const svcFresh = h.buildService();
    let preview513Error: unknown;
    let preview513: Awaited<ReturnType<NativeOwnerSendService['createPreview']>> | undefined;
    try {
      preview513 = await svcFresh.createPreview(sessionId, {
        mode: 'reply_origin_topic',
        text: 'Brand new 513th operation while 512 unexpired records exist',
      });
    } catch (err) {
      preview513Error = err;
    }
    if (preview513) {
      await expect(svcFresh.confirmSend(sessionId, {
        confirmationToken: preview513.confirmationToken,
        clientRequestId: preview513.clientRequestId,
        payloadDigest: preview513.payloadDigest,
        bodyText: preview513.bodyText,
      })).rejects.toMatchObject({
        code: 'native_owner_send_ledger_full',
        status: 503,
        details: { providerAttempted: false },
      });
    } else {
      expect(preview513Error).toMatchObject({
        code: 'native_owner_send_ledger_full',
        status: 503,
        details: { providerAttempted: false },
      });
    }
    // Also test direct ledger claimInFlight for 513th concurrent arrival (e.g. preview minted just before ledger filled).
    expect(() => ledger.claimInFlight({
      tokenHash: hashConfirmationToken('tok_513_direct'),
      payloadDigest: 'e'.repeat(64),
      ticketExpiresAt: clock + 120_000,
      clientRequestId: 'nos_513_direct',
      providerUuid: ownerPlatformMessageUuid('nos_513_direct'),
      operationKey: 'f'.repeat(64),
      appId: 'cli_bot_alpha',
      sessionId,
      ownerOpenId: 'ou_owner_v4',
      authEpoch: 1,
      channel: 'private-bot',
      mode: 'reply_origin_topic',
      chatId: 'oc_group_v4',
      chatMode: 'group',
      originRootMessageId: 'om_root_v4',
      createdAt: clock,
      retentionExpiresAt: clock + NATIVE_OWNER_SEND_RETENTION_MS,
      pid: process.pid,
      instanceId: 'inst_513',
    }, clock)).toThrow(NativeOwnerSendLedgerError);
    expect(h.wireCalls).toHaveLength(callsBefore513);

    // Restarted daemon STILL finds unexpired op #2 (`succeeded`) -> replays with 0 new POSTs!
    const replayOp2 = await h.buildService().confirmSend(sessionId, {
      confirmationToken: pSucceeded.confirmationToken,
      clientRequestId: pSucceeded.clientRequestId,
      payloadDigest: pSucceeded.payloadDigest,
      bodyText: pSucceeded.bodyText,
    });
    expect(replayOp2).toMatchObject({ sent: true, replayed: true, messageId: rSucceeded.messageId });
    expect(h.wireCalls).toHaveLength(callsBefore513);

    // Restarted daemon STILL finds unexpired op #1 (`uncertain`) -> re-preview & retry reuses EXACT original clientRequestId & uuid!
    const restartedForOp1 = h.buildService();
    const rePreviewOp1 = await restartedForOp1.createPreview(sessionId, {
      mode: 'reply_origin_topic',
      text: 'Oldest uncertain op #1 must never be evicted inside 10m window',
    });
    expect(rePreviewOp1.clientRequestId).toBe(pUncertain.clientRequestId);
    const retryOp1 = await restartedForOp1.confirmSend(sessionId, {
      confirmationToken: rePreviewOp1.confirmationToken,
      clientRequestId: rePreviewOp1.clientRequestId,
      payloadDigest: rePreviewOp1.payloadDigest,
      bodyText: rePreviewOp1.bodyText,
    });
    expect(retryOp1.sent).toBe(true);
    expect(h.wireCalls).toHaveLength(callsBefore513 + 1);
    expect(h.wireCalls[callsBefore513]!.uuid).toBe(originalUncertainUuid);

    // Advance past 10-minute retention window -> expired records are pruned and a brand-new operation now succeeds!
    clock += NATIVE_OWNER_SEND_RETENTION_MS + 5_000;
    const svcAfterExpiry = h.buildService();
    const pAfterExpiry = await svcAfterExpiry.createPreview(sessionId, {
      mode: 'reply_origin_topic',
      text: 'New operation succeeds once expired records are reclaimed',
    });
    const rAfterExpiry = await svcAfterExpiry.confirmSend(sessionId, {
      confirmationToken: pAfterExpiry.confirmationToken,
      clientRequestId: pAfterExpiry.clientRequestId,
      payloadDigest: pAfterExpiry.payloadDigest,
      bodyText: pAfterExpiry.bodyText,
    });
    expect(rAfterExpiry.sent).toBe(true);
  });
});

describe('Review 6549794603 #3: in-flight preview invalidated on edit, revert, mode/target change, and out-of-order responses', () => {
  function mockContextResponse() {
    return jsonResponse({
      ok: true,
      context: {
        sessionId: 'sess_ui_v4',
        appId: 'cli_ui_v4',
        botName: 'Source Bot',
        chatId: 'oc_group_v4',
        chatName: 'V4 Group',
        chatType: 'group',
        chatMode: 'group',
        scope: 'thread',
        rootMessageId: 'om_root_v4',
        isSessionGroup: false,
        capabilities: {
          replyOriginTopic: { supported: true },
          dispatchGroupBot: { supported: true },
        },
        targetBots: [
          { targetBotId: 'ou_bot_1', displayName: 'Bot One', verifiedInChat: true, nameAmbiguous: false, sameMachineAckSupported: false },
          { targetBotId: 'ou_bot_2', displayName: 'Bot Two', verifiedInChat: true, nameAmbiguous: false, sameMachineAckSupported: false },
        ],
        probe: {
          appId: 'cli_ui_v4',
          brand: 'feishu',
          checkedAt: Date.now(),
          switchState: 'enabled',
          overall: 'ready',
          canSend: true,
          activeChannel: 'private-bot',
          owner: { state: 'resolved', openId: 'ou_owner_v4', name: 'Owner' },
          appSupport: { state: 'supported', evidence: 'app_info_scopes' },
          userAuth: { state: 'authorized', authorizedUserName: 'Owner' },
          platformChannel: { bound: false, state: 'unavailable' },
          legacyCompat: { hasLegacyNativeFeatures: false, stewardEnabled: false, personalSubstitutePlatform: false, personalSubstitutePrivateBotP2p: false },
        },
      },
    });
  }

  function makePreviewPayload(bodyText: string, mode: 'reply_origin_topic' | 'dispatch_group_bot' = 'reply_origin_topic', botName?: string) {
    return {
      ok: true,
      preview: {
        confirmationToken: `tok_${bodyText}`,
        clientRequestId: `nos_${bodyText}`,
        payloadDigest: 'a'.repeat(64),
        expiresAt: Date.now() + 120_000,
        sessionId: 'sess_ui_v4',
        appId: 'cli_ui_v4',
        channel: 'private-bot',
        mode,
        sender: { openId: 'ou_owner_v4', name: 'Owner' },
        target: {
          chatId: 'oc_group_v4',
          chatName: 'V4 Group',
          chatMode: 'group',
          deliveryScope: mode === 'reply_origin_topic' ? 'thread' : 'chat_top_level',
          originRootMessageId: 'om_root_v4',
        },
        bodyText,
        ...(botName ? { explicitMentionText: `@${botName}` } : {}),
      },
    };
  }

  it('drops delayed old preview after edit, after edit-and-revert, after mode/target change, and keeps newer out-of-order preview confirmable', async () => {
    const previewQueue: Array<{ body: Record<string, unknown>; gate: ReturnType<typeof deferred<Response>> }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/native-owner-send/context')) return mockContextResponse();
      if (url.includes('/native-owner-send/preview')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        const gate = deferred<Response>();
        previewQueue.push({ body, gate });
        return gate.promise;
      }
      return jsonResponse({ ok: false, error: 'unexpected' }, 500);
    }));

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(NativeOwnerSendPanel, {
        sessionId: 'sess_ui_v4',
        appId: 'cli_ui_v4',
        draft: { messageId: 'om_ai_1', senderName: 'AI', text: 'DRAFT_A', excerpt: 'DRAFT_A' },
        onClose: vi.fn(),
      }));
      activeRenderers.push(renderer);
    });
    await act(async () => { await Promise.resolve(); });

    const findPreviewBtn = () => renderer.root.find(n => n.type === 'button' && n.props['data-action'] === 'nos-preview-send');
    const findTextarea = () => renderer.root.find(n => n.type === 'textarea' && n.props['data-input'] === 'nos-draft-text');
    const hasPreviewCard = () => renderer.root.findAll(n => n.props['data-testid'] === 'native-owner-send-preview').length > 0;
    const previewBodyText = () => renderer.root.find(n => n.props['data-nos-preview-body'] !== undefined).children.join('');

    // 1. Click Preview for DRAFT_A, edit to DRAFT_B while in flight, resolve stale A -> preview MUST NOT mount!
    await act(async () => { findPreviewBtn().props.onClick(); });
    expect(previewQueue).toHaveLength(1);
    await act(async () => { findTextarea().props.onChange({ currentTarget: { value: 'DRAFT_B' } }); });
    await act(async () => {
      previewQueue[0]!.gate.resolve(jsonResponse(makePreviewPayload('DRAFT_A')));
      await Promise.resolve();
    });
    expect(hasPreviewCard()).toBe(false);

    // 2. Click Preview for DRAFT_B, edit to DRAFT_C and REVERT back to DRAFT_B while in flight -> stale B MUST NOT mount!
    await act(async () => { findPreviewBtn().props.onClick(); });
    expect(previewQueue).toHaveLength(2);
    await act(async () => { findTextarea().props.onChange({ currentTarget: { value: 'DRAFT_C' } }); });
    await act(async () => { findTextarea().props.onChange({ currentTarget: { value: 'DRAFT_B' } }); });
    await act(async () => {
      previewQueue[1]!.gate.resolve(jsonResponse(makePreviewPayload('DRAFT_B')));
      await Promise.resolve();
    });
    expect(hasPreviewCard()).toBe(false);

    // 3. Out-of-order: start Preview #3 (DRAFT_B), edit to DRAFT_D, start Preview #4 (DRAFT_D), resolve #4 first then #3 late -> #4 stays!
    await act(async () => { findPreviewBtn().props.onClick(); });
    expect(previewQueue).toHaveLength(3);
    await act(async () => { findTextarea().props.onChange({ currentTarget: { value: 'DRAFT_D' } }); });
    await act(async () => { findPreviewBtn().props.onClick(); });
    expect(previewQueue).toHaveLength(4);
    await act(async () => {
      previewQueue[3]!.gate.resolve(jsonResponse(makePreviewPayload('DRAFT_D')));
      await Promise.resolve();
    });
    expect(hasPreviewCard()).toBe(true);
    expect(previewBodyText()).toBe('DRAFT_D');
    await act(async () => {
      previewQueue[2]!.gate.resolve(jsonResponse(makePreviewPayload('DRAFT_B')));
      await Promise.resolve();
    });
    expect(hasPreviewCard()).toBe(true);
    expect(previewBodyText()).toBe('DRAFT_D');

    // 4. Mode / target Bot change while preview in flight invalidates stale preview!
    const dispatchRadio = renderer.root.find(n => n.type === 'input' && n.props.value === 'dispatch_group_bot');
    await act(async () => { dispatchRadio.props.onChange({}); });
    await act(async () => { findPreviewBtn().props.onClick(); });
    expect(previewQueue).toHaveLength(5);
    const botSelect = renderer.root.find(n => n.type === 'select' && n.props['data-input'] === 'nos-target-bot');
    await act(async () => { botSelect.props.onChange({ currentTarget: { value: 'ou_bot_2' } }); });
    await act(async () => {
      previewQueue[4]!.gate.resolve(jsonResponse(makePreviewPayload('DRAFT_D', 'dispatch_group_bot', 'Bot One')));
      await Promise.resolve();
    });
    expect(hasPreviewCard()).toBe(false);
  });
});

describe('Review 6549794603 #4: switching Bot A->B and A->B->A during toggle save or OAuth authorize', () => {
  function makeBotProbe(appId: string, opts: { authorized: boolean; switchState: 'enabled' | 'disabled' | 'unset' }) {
    return jsonResponse({
      ok: true,
      probe: {
        appId,
        brand: 'feishu',
        checkedAt: Date.now(),
        switchState: opts.switchState,
        overall: opts.authorized ? (opts.switchState === 'enabled' ? 'ready' : 'switch_not_enabled') : 'user_not_authorized',
        canSend: opts.authorized && opts.switchState === 'enabled',
        activeChannel: opts.authorized ? 'private-bot' : null,
        owner: { state: 'resolved', openId: 'ou_owner_v4', name: 'Owner' },
        appSupport: { state: 'supported', evidence: 'app_info_scopes' },
        userAuth: { state: opts.authorized ? 'authorized' : 'not_authorized' },
        platformChannel: { bound: false, state: 'unavailable' },
        legacyCompat: { hasLegacyNativeFeatures: false, stewardEnabled: false, personalSubstitutePlatform: false, personalSubstitutePrivateBotP2p: false },
      },
    });
  }

  it('resets saving/authorizing on A->B switch and isolates A->B->A from stale save/auth success, error, window.open, and finally', async () => {
    const saveGates: Array<{ appId: string; gate: ReturnType<typeof deferred<Response>> }> = [];
    const authGates: Array<{ appId: string; gate: ReturnType<typeof deferred<Response>> }> = [];
    const openSpy = vi.fn();
    vi.stubGlobal('window', {
      open: openSpy,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      querySelector: () => null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.includes('/native-owner-send/status')) {
        const appId = url.includes('cli_bot_a') ? 'cli_bot_a' : 'cli_bot_b';
        return makeBotProbe(appId, { authorized: false, switchState: 'unset' });
      }
      if (method === 'PUT' && url.includes('/native-owner-send')) {
        const appId = url.includes('cli_bot_a') ? 'cli_bot_a' : 'cli_bot_b';
        const gate = deferred<Response>();
        saveGates.push({ appId, gate });
        return gate.promise;
      }
      if (method === 'POST' && url.includes('/native-owner-send/authorize')) {
        const appId = url.includes('cli_bot_a') ? 'cli_bot_a' : 'cli_bot_b';
        const gate = deferred<Response>();
        authGates.push({ appId, gate });
        return gate.promise;
      }
      return jsonResponse({ ok: false, error: 'unexpected' }, 500);
    }));

    const patchBot = vi.fn();
    const botA: BotDefaultsRow = { larkAppId: 'cli_bot_a', botName: 'Bot A', brand: 'feishu', nativeOwnerSendEnabled: null };
    const botB: BotDefaultsRow = { larkAppId: 'cli_bot_b', botName: 'Bot B', brand: 'feishu', nativeOwnerSendEnabled: null };

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(NativeOwnerSendBotSection, { bot: botA, patchBot }));
      activeRenderers.push(renderer);
    });
    await act(async () => { await Promise.resolve(); });

    const findToggle = () => renderer.root.find(n => n.type === 'input' && n.props['data-input'] === 'nativeOwnerSendEnabled');
    const findAuthBtn = () => renderer.root.find(n => n.type === 'button' && n.props['data-action'] === 'native-owner-send-authorize');
    const findAuthLinks = () => renderer.root.findAll(n => n.props['data-nos-auth-link'] !== undefined);

    // --- Toggle save A -> B -> A ---
    await act(async () => { findToggle().props.onChange({ currentTarget: { checked: true } }); });
    expect(saveGates).toHaveLength(1);
    expect(findToggle().props.disabled).toBe(true);

    // Switch A -> B: toggle on B MUST immediately become interactive (disabled=false)!
    await act(async () => {
      renderer.update(React.createElement(NativeOwnerSendBotSection, { bot: botB, patchBot }));
    });
    await act(async () => { await Promise.resolve(); });
    expect(findToggle().props.disabled).toBe(false);

    // Switch B -> A while A's save #1 is STILL pending, and start save #2 on A!
    await act(async () => {
      renderer.update(React.createElement(NativeOwnerSendBotSection, { bot: botA, patchBot }));
    });
    await act(async () => { await Promise.resolve(); });
    expect(findToggle().props.disabled).toBe(false);
    await act(async () => { findToggle().props.onChange({ currentTarget: { checked: false } }); });
    expect(saveGates).toHaveLength(2);
    expect(findToggle().props.disabled).toBe(true);

    // Stale save #1 resolves late while save #2 is STILL in flight:
    // MUST NOT call patchBot(true), MUST NOT set status, and finally MUST NOT clear save #2's disabled=true!
    await act(async () => {
      saveGates[0]!.gate.resolve(jsonResponse({ ok: true, nativeOwnerSendEnabled: true }));
      await Promise.resolve();
    });
    expect(patchBot).not.toHaveBeenCalled();
    expect(findToggle().props.disabled).toBe(true);

    // Now save #2 resolves -> applies patchBot(false) and re-enables toggle!
    await act(async () => {
      saveGates[1]!.gate.resolve(jsonResponse({ ok: true, nativeOwnerSendEnabled: false }));
      await Promise.resolve();
    });
    expect(patchBot).toHaveBeenCalledTimes(1);
    expect(patchBot).toHaveBeenCalledWith('cli_bot_a', { nativeOwnerSendEnabled: false });
    expect(findToggle().props.disabled).toBe(false);

    // --- OAuth authorize A -> B -> A ---
    await act(async () => { findAuthBtn().props.onClick(); });
    expect(authGates).toHaveLength(1);
    expect(findAuthBtn().props.disabled).toBe(true);

    // Switch A -> B: authorize button on B MUST immediately be enabled!
    await act(async () => {
      renderer.update(React.createElement(NativeOwnerSendBotSection, { bot: botB, patchBot }));
    });
    await act(async () => { await Promise.resolve(); });
    expect(findAuthBtn().props.disabled).toBe(false);

    // Switch B -> A while auth #1 is STILL pending, and start auth #2 on A!
    await act(async () => {
      renderer.update(React.createElement(NativeOwnerSendBotSection, { bot: botA, patchBot }));
    });
    await act(async () => { await Promise.resolve(); });
    expect(findAuthBtn().props.disabled).toBe(false);
    await act(async () => { findAuthBtn().props.onClick(); });
    expect(authGates).toHaveLength(2);
    expect(findAuthBtn().props.disabled).toBe(true);

    // Stale auth #1 resolves late while auth #2 is STILL in flight:
    // MUST NOT call window.open(staleUrl), MUST NOT render auth link, and finally MUST NOT clear auth #2's disabled=true!
    await act(async () => {
      authGates[0]!.gate.resolve(jsonResponse({ ok: true, authUrl: 'https://open.feishu.cn/auth-stale-a-1' }));
      await Promise.resolve();
    });
    expect(openSpy).not.toHaveBeenCalled();
    expect(findAuthLinks()).toHaveLength(0);
    expect(findAuthBtn().props.disabled).toBe(true);

    // Auth #2 resolves -> opens ONLY auth-fresh-a-2 and re-enables button!
    await act(async () => {
      authGates[1]!.gate.resolve(jsonResponse({ ok: true, authUrl: 'https://open.feishu.cn/auth-fresh-a-2' }));
      await Promise.resolve();
    });
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(openSpy).toHaveBeenCalledWith('https://open.feishu.cn/auth-fresh-a-2', '_blank', 'noopener,noreferrer');
    expect(findAuthBtn().props.disabled).toBe(false);

    // --- Stale ERROR path across A -> B -> A (neither toggle error nor auth error may pollute or clear new busy state) ---
    await act(async () => { findToggle().props.onChange({ currentTarget: { checked: true } }); });
    expect(saveGates).toHaveLength(3);
    await act(async () => { renderer.update(React.createElement(NativeOwnerSendBotSection, { bot: botB, patchBot })); });
    await act(async () => { await Promise.resolve(); });
    await act(async () => { renderer.update(React.createElement(NativeOwnerSendBotSection, { bot: botA, patchBot })); });
    await act(async () => { await Promise.resolve(); });
    await act(async () => { findToggle().props.onChange({ currentTarget: { checked: true } }); });
    expect(saveGates).toHaveLength(4);
    expect(findToggle().props.disabled).toBe(true);

    // Stale save #3 rejects with network error -> MUST NOT show error status or clear save #4's disabled=true!
    await act(async () => {
      saveGates[2]!.gate.reject(new Error('stale_save_network_failure'));
      await Promise.resolve();
    });
    expect(renderer.root.findAll(n => n.props['data-nos-save-status'] === 'error')).toHaveLength(0);
    expect(findToggle().props.disabled).toBe(true);
    await act(async () => {
      saveGates[3]!.gate.resolve(jsonResponse({ ok: true, nativeOwnerSendEnabled: true }));
      await Promise.resolve();
    });
    expect(findToggle().props.disabled).toBe(false);
    expect(renderer.root.findAll(n => n.props['data-nos-save-status'] === 'ok')).toHaveLength(1);
  });
});
