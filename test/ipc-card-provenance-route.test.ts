/**
 * POST /api/sessions/:sessionId/card-provenance-record — host-daemon write-back
 * for a `botmux send` CLI in a managed local-isolated/remote worker whose
 * HOME/filesystem is disjoint from the daemon that receives card clicks.
 *
 * Trust boundary pinned here (independent adversarial review R12):
 *  - the route writes ONLY first-owner CLI bindings; a client-supplied
 *    `rebind` is rejected (ownership rebind is an in-process gateway-only
 *    invariant and must not be reachable by the session-CLI principal);
 *  - larkAppId is authoritative from the authenticated live session, not the
 *    request body (no cross-app poisoning);
 *  - the session capability is scoped to the URL session;
 *  - payload identity fields are validated and the response does not echo the
 *    stored binding (no owner enumeration oracle).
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

const SECRET = 'card-provenance-route-secret';
const CAP_A = 'ab12cd34'.repeat(8);
const CAP_B = 'ef56ab78'.repeat(8);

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

async function setup(sessions: Record<string, any> = { 'sess-a': liveSession('sess-a', CAP_A) }): Promise<void> {
  dataDir = mkdtempSync(join(tmpdir(), 'ipc-card-provenance-'));
  prevDataDir = config.session.dataDir;
  config.session.dataDir = dataDir;
  store = new MemoryCardActionProvenanceStore();
  setCardActionProvenanceStoreForTest(store);
  vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation((id: string) => sessions[id]);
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
  it('writes the first-owner record into the host store with the session capability', async () => {
    await setup();
    const res = await post('sess-a', validRecord());
    expect(res).toMatchObject({ status: 200, json: { ok: true } });
    expect(res.json.result).toBeUndefined(); // no binding echo
    expect(store!.get('om_remote_card')).toMatchObject({
      messageId: 'om_remote_card', larkAppId: 'cli_app', pluginId: 'demo', source: 'cli-send',
    });
  });

  it('authoritative-ly uses the live session app id and ignores a body app id', async () => {
    await setup({ 'sess-a': liveSession('sess-a', CAP_A, 'cli_host_app') });
    const res = await post('sess-a', validRecord({ larkAppId: 'cli_attacker_app' }));
    expect(res.status).toBe(200);
    expect(store!.get('om_remote_card')?.larkAppId).toBe('cli_host_app');
  });

  it('rejects a client-supplied rebind and leaves an existing owner unchanged', async () => {
    await setup();
    store!.record({ messageId: 'om_victim', larkAppId: 'cli_app', pluginId: 'legit', source: 'cli-send' });
    const res = await post('sess-a', validRecord({
      messageId: 'om_victim', pluginId: 'evil', source: 'plugin-card-response', rebind: true,
    }));
    expect(res).toMatchObject({ status: 400, json: { ok: false, error: 'rebind_not_supported_over_ipc' } });
    expect(store!.get('om_victim')).toMatchObject({ pluginId: 'legit', larkAppId: 'cli_app' });

    // A non-rebind conflicting write is still first-owner-immutable (200, no overwrite).
    const conflict = await post('sess-a', validRecord({
      messageId: 'om_victim', pluginId: 'evil', source: 'cli-send',
    }));
    expect(conflict.status).toBe(200);
    expect(store!.get('om_victim')?.pluginId).toBe('legit');
  });

  it('403s without a capability or with another session\'s capability', async () => {
    await setup({
      'sess-a': liveSession('sess-a', CAP_A),
      'sess-b': liveSession('sess-b', CAP_B),
    });
    expect((await post('sess-a', {
      messageId: 'om_card', larkAppId: 'cli_app', pluginId: 'demo', source: 'cli-send',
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
    expect((await post('sess-a', validRecord({ source: 'evil-source' }))).status).toBe(400);
    expect((await post('sess-a', '{not json')).status).toBe(400);
    expect(store!.get('om_remote_card')).toBeUndefined();
  });
});
