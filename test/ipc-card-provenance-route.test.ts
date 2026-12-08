/**
 * POST /api/sessions/:sessionId/card-provenance-record — host-daemon write-back
 * for a `botmux send` CLI in a managed local-isolated/remote worker whose
 * HOME/filesystem is disjoint from the daemon that receives card clicks.
 *
 * Authorization model (Kimi R12/R13 blockers + independent adversarial
 * review): the session capability alone is NOT enough to bind an arbitrary
 * om_. The route requires a ledger receipt proof verified against the
 * host-readable turn-send ledger in the shared SESSION_DATA_DIR:
 *   - the ledger final for (ds.larkAppId, URL sessionId, body.turnId) must
 *     carry body.messageId as its delivered message;
 *   - SHA-256(body.identity) must equal the final fingerprint (the exact
 *     canonical request identity the sending CLI fingerprinted);
 *   - the identity's pluginCardActionId must equal body.pluginId.
 * This binds current turn + plugin + request identity → om_ unforgeably;
 * chat/topic metadata alone was rejected as insufficient (same-topic other
 * plugin cards are visible to the session CLI).
 *
 * Other boundaries: client `rebind` is rejected (rebind is an in-process
 * gateway invariant); larkAppId is authoritative from the live session;
 * the response does not echo the stored binding.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  setIpcAuthSecret,
  startIpcServer,
  type IpcServerHandle,
} from '../src/core/dashboard-ipc-server.js';
import * as workerPool from '../src/core/worker-pool.js';
import { config } from '../src/config.js';
import {
  MemoryCardActionProvenanceStore,
  setCardActionProvenanceStoreForTest,
} from '../src/core/plugins/card-action-provenance.js';
import { createPluginCardActionGateway } from '../src/core/plugins/card-actions/gateway.js';
import { TurnSendLedger } from '../src/services/turn-send-ledger.js';
import { buildTurnRequestIdentity } from '../src/core/turn-request-identity.js';

const SECRET = 'card-provenance-route-secret';
const CAP_A = 'ab12cd34'.repeat(8);
const CAP_B = 'ef56ab78'.repeat(8);

const identityBase = {
  content: 'plugin card',
  destination: { mode: 'lark-im', larkAppId: 'cli_app', sessionId: 'sess-a', chatId: 'oc_sess-a' },
  addressing: { mentions: [] },
  presentation: { customCard: true },
  controls: {},
  attachments: { images: [], files: [], videos: [] },
};

let handle: IpcServerHandle | null = null;
let dataDir: string | null = null;
let prevDataDir: string | null = null;
let store: MemoryCardActionProvenanceStore | null = null;

afterEach(async () => {
  if (handle) await handle.close();
  handle = null;
  setIpcAuthSecret(null);
  setCardActionProvenanceStoreForTest(undefined);
  store = null;
  if (prevDataDir !== null) config.session.dataDir = prevDataDir;
  prevDataDir = null;
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  dataDir = null;
  vi.restoreAllMocks();
});

function liveSession(sessionId: string, capability: string, appId = 'cli_app'): any {
  return {
    session: { sessionId, status: 'active', scope: 'chat', chatId: `oc_${sessionId}` },
    worker: { killed: false, connected: true, send: vi.fn() },
    larkAppId: appId,
    chatId: `oc_${sessionId}`,
    chatType: 'group',
    managedTurnOrigin: { capability, turnId: 'turn-1', dispatchAttempt: 1 },
  };
}

async function setup(sessions: Record<string, any> = { 'sess-a': liveSession('sess-a', CAP_A) }): Promise<TurnSendLedger> {
  dataDir = mkdtempSync(join(tmpdir(), 'ipc-card-provenance-'));
  prevDataDir = config.session.dataDir;
  config.session.dataDir = dataDir;
  store = new MemoryCardActionProvenanceStore();
  setCardActionProvenanceStoreForTest(store);
  vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation((id: string) => sessions[id]);
  setIpcAuthSecret(SECRET);
  handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
  return new TurnSendLedger(dataDir);
}

async function post(sessionId: string, body: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`http://127.0.0.1:${handle!.port}/api/sessions/${encodeURIComponent(sessionId)}/card-provenance-record`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => undefined) };
}

function proofBody(overrides: Record<string, unknown> = {}) {
  const identity = buildTurnRequestIdentity({ ...identityBase, pluginCardActionId: 'demo' });
  return {
    originCapability: CAP_A,
    messageId: 'om_card_1',
    pluginId: 'demo',
    source: 'cli-send',
    turnId: 'turn-1',
    identity,
    ...overrides,
  };
}

describe('POST /api/sessions/:sessionId/card-provenance-record (ledger receipt proof)', () => {
  it('writes the binding when the ledger final proves turn+plugin+identity→om_', async () => {
    const ledger = await setup();
    const identity = buildTurnRequestIdentity({ ...identityBase, pluginCardActionId: 'demo' });
    await ledger.execute(
      { larkAppId: 'cli_app', sessionId: 'sess-a', turnId: 'turn-1' },
      'final', identity, async () => 'om_card_1',
    );

    const res = await post('sess-a', proofBody());
    expect(res).toMatchObject({ status: 200, json: { ok: true } });
    expect(res.json.result).toBeUndefined(); // no binding echo
    expect(store!.get('om_card_1')).toMatchObject({
      messageId: 'om_card_1', larkAppId: 'cli_app', pluginId: 'demo', source: 'cli-send',
    });
  });

  it('rejects an identity hash that does not match the ledger final', async () => {
    const ledger = await setup();
    const identity = buildTurnRequestIdentity({ ...identityBase, pluginCardActionId: 'demo' });
    await ledger.execute(
      { larkAppId: 'cli_app', sessionId: 'sess-a', turnId: 'turn-1' },
      'final', identity, async () => 'om_card_1',
    );
    const tampered = identity.replace('plugin card', 'plugin card TAMPERED');
    const res = await post('sess-a', proofBody({ identity: tampered }));
    expect(res).toMatchObject({ status: 403, json: { error: 'provenance_identity_mismatch' } });
    expect(store!.get('om_card_1')).toBeUndefined();
  });

  it('rejects a pluginId that disagrees with the identity bound to the ledger', async () => {
    const ledger = await setup();
    const otherIdentity = buildTurnRequestIdentity({ ...identityBase, pluginCardActionId: 'other-plugin' });
    await ledger.execute(
      { larkAppId: 'cli_app', sessionId: 'sess-a', turnId: 'turn-2' },
      'final', otherIdentity, async () => 'om_other_card',
    );
    const res = await post('sess-a', proofBody({
      messageId: 'om_other_card', pluginId: 'demo', turnId: 'turn-2', identity: otherIdentity,
    }));
    expect(res).toMatchObject({ status: 400, json: { error: 'provenance_plugin_mismatch' } });
    expect(store!.get('om_other_card')).toBeUndefined();
  });

  it('rejects a messageId/turn with no matching ledger delivery', async () => {
    const ledger = await setup();
    const identity = buildTurnRequestIdentity({ ...identityBase, pluginCardActionId: 'demo' });
    await ledger.execute(
      { larkAppId: 'cli_app', sessionId: 'sess-a', turnId: 'turn-1' },
      'final', identity, async () => 'om_card_1',
    );
    // Unknown turn.
    const noTurn = await post('sess-a', proofBody({ turnId: 'turn-nope' }));
    expect(noTurn).toMatchObject({ status: 403, json: { error: 'provenance_delivery_not_found' } });
    // Known turn but wrong message id.
    const wrongMsg = await post('sess-a', proofBody({ messageId: 'om_wrong_message' }));
    expect(wrongMsg).toMatchObject({ status: 403, json: { error: 'provenance_delivery_not_found' } });
    expect(store!.get('om_wrong_message')).toBeUndefined();
  });

  it('keeps the rebind rejection and session capability auth boundaries', async () => {
    await setup({
      'sess-a': liveSession('sess-a', CAP_A),
      'sess-b': liveSession('sess-b', CAP_B),
    });
    const rebind = await post('sess-a', proofBody({ rebind: true }));
    expect(rebind).toMatchObject({ status: 400, json: { error: 'rebind_not_supported_over_ipc' } });

    const noCred = await post('sess-a', { messageId: 'om_card_1', pluginId: 'demo', source: 'cli-send', turnId: 'turn-1', identity: 'x' });
    expect(noCred.status).toBe(403);

    const cross = await post('sess-b', proofBody({ originCapability: CAP_A }));
    expect(cross.status).toBe(403);
  });

  it('400s malformed record/proof fields', async () => {
    await setup();
    expect((await post('sess-a', proofBody({ messageId: 'bad-id' }))).status).toBe(400);
    expect((await post('sess-a', proofBody({ pluginId: 'bad id!' }))).status).toBe(400);
    expect((await post('sess-a', proofBody({ source: 'plugin-card-response' }))).status).toBe(400);
    expect((await post('sess-a', proofBody({ turnId: '' }))).status).toBe(400);
    expect((await post('sess-a', proofBody({ identity: '' }))).status).toBe(400);
    expect((await post('sess-a', '{not json')).status).toBe(400);
  });

  it('a rejected/unproven om_ does not drive the real gateway to the claimed plugin', async () => {
    await setup();
    const requestSpy = vi.fn(async (url: string) => new Response('{}', { status: 200 }));
    const fallbackSpy = vi.fn(async () => ({ fallback: true }));
    const gateway = createPluginCardActionGateway({
      resolvePluginIds: () => ['victim'],
      readRegistry: () => ({ plugins: { victim: {
        id: 'victim',
        contributions: { cardActions: { schemaVersion: 1, endpoint: '/cb', actions: ['demo.pick'] } },
      } } } as any),
      readServiceState: () => ({ pluginId: 'victim', status: 'online', port: 43211 }) as any,
      readToken: () => 'tok',
      request: requestSpy,
      fallback: fallbackSpy,
      readProvenance: (id: string) => store!.get(id),
      recordProvenance: (input: any) => store!.record(input),
      log: { info() {}, warn() {}, error() {} },
    });
    await gateway.dispatch(
      { action: { name: 'demo.pick' }, open_message_id: 'om_unproven' } as any,
      'cli_app',
    );
    expect(store!.get('om_unproven')).toBeUndefined();
    expect(fallbackSpy).toHaveBeenCalledOnce();
    expect(requestSpy).not.toHaveBeenCalled();
  });
});
