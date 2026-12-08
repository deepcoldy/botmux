/**
 * POST /api/sessions/:sessionId/card-provenance-record — host-daemon write-back
 * for a `botmux send` CLI in a managed local-isolated/remote worker whose
 * HOME/filesystem is disjoint from the daemon that receives card clicks.
 *
 * Trust boundary (Kimi R12 blocker + independent adversarial review):
 *  - session capability auth is scoped to the URL session;
 *  - the route writes ONLY first-owner cli-send bindings; client `rebind` is
 *    rejected (rebind is an in-process gateway-only invariant);
 *  - larkAppId is authoritative from the live session;
 *  - the om_ must verify via the HOST Lark credentials as a real message in
 *    the session's own chat/topic (delivery receipt) — a fabricated or
 *    foreign-chat id is rejected before any write, so a confined CLI cannot
 *    first-write a hijack binding for an unrelated card;
 *  - the response does not echo the stored binding.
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
import * as larkClient from '../src/im/lark/client.js';
import { config } from '../src/config.js';
import {
  MemoryCardActionProvenanceStore,
  setCardActionProvenanceStoreForTest,
} from '../src/core/plugins/card-action-provenance.js';
import { createPluginCardActionGateway } from '../src/core/plugins/card-actions/gateway.js';

const SECRET = 'card-provenance-route-secret';
const CAP_A = 'ab12cd34'.repeat(8);
const CAP_B = 'ef56ab78'.repeat(8);

let handle: IpcServerHandle | null = null;
let dataDir: string | null = null;
let prevDataDir: string | null = null;
let store: MemoryCardActionProvenanceStore | null = null;
let detailSpy: ReturnType<typeof vi.spyOn> | null = null;

afterEach(async () => {
  if (handle) await handle.close();
  handle = null;
  setIpcAuthSecret(null);
  setCardActionProvenanceStoreForTest(undefined);
  store = null;
  detailSpy = null;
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

async function setup(sessions: Record<string, any> = { 'sess-a': liveSession('sess-a', CAP_A) }): Promise<void> {
  dataDir = mkdtempSync(join(tmpdir(), 'ipc-card-provenance-'));
  prevDataDir = config.session.dataDir;
  config.session.dataDir = dataDir;
  store = new MemoryCardActionProvenanceStore();
  setCardActionProvenanceStoreForTest(store);
  vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation((id: string) => sessions[id]);
  // Host-side delivery receipt: by default every id resolves to a message in
  // the calling session's chat; individual tests override this.
  detailSpy = vi.spyOn(larkClient, 'getMessageDetail').mockImplementation(
    async (_appId: string, messageId: string) => ({ items: [{ message_id: messageId, chat_id: 'oc_sess-a' }] }),
  );
  setIpcAuthSecret(SECRET);
  handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
}

async function post(sessionId: string, body: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`http://127.0.0.1:${handle!.port}/api/sessions/${encodeURIComponent(sessionId)}/card-provenance-record`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => undefined) };
}

const validRecord = (overrides: Record<string, unknown> = {}) => ({
  originCapability: CAP_A,
  messageId: 'om_remote_card',
  larkAppId: 'cli_app',
  pluginId: 'demo',
  source: 'cli-send',
  ...overrides,
});

describe('POST /api/sessions/:sessionId/card-provenance-record', () => {
  it('writes the first-owner record after host-verifying the message in the session chat', async () => {
    await setup();
    const res = await post('sess-a', validRecord());
    expect(res).toMatchObject({ status: 200, json: { ok: true } });
    expect(res.json.result).toBeUndefined(); // no binding echo
    expect(detailSpy).toHaveBeenCalledWith('cli_app', 'om_remote_card', expect.objectContaining({ userCardContent: false }));
    expect(store!.get('om_remote_card')).toMatchObject({
      messageId: 'om_remote_card', larkAppId: 'cli_app', pluginId: 'demo', source: 'cli-send',
    });
  });

  it('authoritative-ly uses the live session app id and ignores a body app id', async () => {
    await setup({ 'sess-a': liveSession('sess-a', CAP_A, 'cli_host_app') });
    const res = await post('sess-a', validRecord({ larkAppId: 'cli_attacker_app' }));
    expect(res.status).toBe(200);
    expect(detailSpy).toHaveBeenCalledWith('cli_host_app', 'om_remote_card', expect.anything());
    expect(store!.get('om_remote_card')?.larkAppId).toBe('cli_host_app');
  });

  it('rejects a client-supplied rebind and keeps an existing owner immutable', async () => {
    await setup();
    store!.record({ messageId: 'om_victim', larkAppId: 'cli_app', pluginId: 'legit', source: 'cli-send' });
    const rebind = await post('sess-a', validRecord({
      messageId: 'om_victim', pluginId: 'evil', source: 'plugin-card-response', rebind: true,
    }));
    expect(rebind).toMatchObject({ status: 400, json: { ok: false, error: 'rebind_not_supported_over_ipc' } });
    expect(store!.get('om_victim')).toMatchObject({ pluginId: 'legit' });

    // A non-rebind conflicting write is first-owner-immutable (200, no overwrite).
    const conflict = await post('sess-a', validRecord({ messageId: 'om_victim', pluginId: 'evil' }));
    expect(conflict.status).toBe(200);
    expect(store!.get('om_victim')?.pluginId).toBe('legit');
  });

  it('403s without a capability or with another session\'s capability', async () => {
    await setup({
      'sess-a': liveSession('sess-a', CAP_A),
      'sess-b': liveSession('sess-b', CAP_B),
    });
    expect((await post('sess-a', {
      messageId: 'om_card', pluginId: 'demo', source: 'cli-send',
    })).status).toBe(403);
    const cross = await post('sess-b', validRecord({ originCapability: CAP_A, messageId: 'om_cross' }));
    expect(cross.status).toBe(403);
    expect(store!.get('om_cross')).toBeUndefined();
  });

  it('400s malformed message id, plugin id or source', async () => {
    await setup();
    expect((await post('sess-a', validRecord({ messageId: 'not-an-om-id' }))).status).toBe(400);
    expect((await post('sess-a', validRecord({ messageId: `om_${'a'.repeat(200)}` }))).status).toBe(400);
    expect((await post('sess-a', validRecord({ pluginId: 'bad id!' }))).status).toBe(400);
    expect((await post('sess-a', validRecord({ source: 'plugin-card-response' }))).status).toBe(400);
    expect((await post('sess-a', '{not json')).status).toBe(400);
    expect(store!.get('om_remote_card')).toBeUndefined();
  });

  it('rejects an unrelated/foreign-chat or unverifiable om_ before any write (Kimi R12 negative)', async () => {
    await setup();
    // Real message but in another chat/app conversation.
    detailSpy!.mockResolvedValueOnce({ items: [{ message_id: 'om_foreign', chat_id: 'oc_other_chat' }] });
    const foreign = await post('sess-a', validRecord({ messageId: 'om_foreign', pluginId: 'victim' }));
    expect(foreign).toMatchObject({ status: 403, json: { error: 'provenance_message_wrong_chat' } });
    expect(store!.get('om_foreign')).toBeUndefined();

    // Fabricated id: host read finds nothing / throws.
    detailSpy!.mockRejectedValueOnce(new Error('message not found'));
    const ghost = await post('sess-a', validRecord({ messageId: 'om_ghost', pluginId: 'victim' }));
    expect(ghost.status).toBe(404);
    expect(store!.get('om_ghost')).toBeUndefined();

    // The rejected first-write must not drive the real gateway to the claimed plugin.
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
      { action: { name: 'demo.pick' }, open_message_id: 'om_ghost' } as any,
      'cli_app',
    );
    expect(store!.get('om_ghost')).toBeUndefined();
    expect(fallbackSpy).toHaveBeenCalledOnce();
    expect(requestSpy).not.toHaveBeenCalled();
  });
});
