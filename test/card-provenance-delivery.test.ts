import { describe, expect, it, vi } from 'vitest';
import {
  deliverCardActionProvenance,
  CARD_PROVENANCE_IPC_ROUTE,
} from '../src/core/plugins/card-provenance-delivery.js';
import { MemoryCardActionProvenanceStore } from '../src/core/plugins/card-action-provenance.js';

const input = {
  messageId: 'om_card_1',
  larkAppId: 'cli_a',
  pluginId: 'demo',
  source: 'cli-send' as const,
};

const jsonResponse = (body: unknown, ok = true, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('deliverCardActionProvenance', () => {
  it('writes through the host IPC route when available and skips the local store', async () => {
    const localStore = new MemoryCardActionProvenanceStore();
    const postIpc = vi.fn(async () => jsonResponse({ ok: true, result: { record: { ...input }, conflict: false } }));

    const outcome = await deliverCardActionProvenance(input, {
      ipcPort: 12345,
      sessionId: 'sess-1',
      postIpc,
      localStore,
    });

    expect(outcome.via).toBe('ipc');
    expect(postIpc).toHaveBeenCalledOnce();
    const [port, sessionId, route, payload, signal] = postIpc.mock.calls[0]!;
    expect(port).toBe(12345);
    expect(sessionId).toBe('sess-1');
    expect(route).toBe(CARD_PROVENANCE_IPC_ROUTE);
    expect(payload).toMatchObject({ messageId: 'om_card_1', pluginId: 'demo', source: 'cli-send' });
    expect(signal).toBeInstanceOf(AbortSignal);
    // The local fallback store was not touched.
    expect(localStore.get('om_card_1')).toBeUndefined();
  });

  it('forwards the ledger receipt proof (turnId + identity) in the IPC payload', async () => {
    const postIpc = vi.fn(async () => jsonResponse({ ok: true }));
    const identity = JSON.stringify({ version: 2, pluginCardActionId: 'demo' });
    await deliverCardActionProvenance(input, {
      ipcPort: 12345,
      sessionId: 'sess-1',
      postIpc,
      proof: { turnId: 'turn-9', identity },
    });
    expect(postIpc.mock.calls[0]![3]).toMatchObject({ turnId: 'turn-9', identity });
  });

  it('sends only the first-owner binding fields over IPC (no rebind primitive)', async () => {
    const postIpc = vi.fn(async () => jsonResponse({ ok: true }));
    await deliverCardActionProvenance(
      { ...input, source: 'cli-send' },
      { ipcPort: 1, sessionId: 's', postIpc },
    );
    const payload = postIpc.mock.calls[0]![3] as Record<string, unknown>;
    expect(payload).toEqual({
      messageId: 'om_card_1', larkAppId: 'cli_a', pluginId: 'demo', source: 'cli-send',
    });
    expect('rebind' in payload).toBe(false);
  });

  it('falls back to the local store when IPC rejects, returns non-ok, or reports failure', async () => {
    // IPC transport failure.
    const local1 = new MemoryCardActionProvenanceStore();
    const r1 = await deliverCardActionProvenance(input, {
      ipcPort: 1, sessionId: 's', localStore: local1,
      postIpc: vi.fn(async () => { throw new Error('ECONNREFUSED'); }),
    });
    expect(r1.via).toBe('local');
    expect(local1.get('om_card_1')?.pluginId).toBe('demo');

    // HTTP 500.
    const local2 = new MemoryCardActionProvenanceStore();
    const r2 = await deliverCardActionProvenance(input, {
      ipcPort: 1, sessionId: 's', localStore: local2,
      postIpc: vi.fn(async () => jsonResponse({ ok: false, error: 'boom' }, false, 500)),
    });
    expect(r2.via).toBe('local');
    expect(local2.get('om_card_1')).toBeDefined();

    // Older daemon: route missing (404 with non-JSON body).
    const local3 = new MemoryCardActionProvenanceStore();
    const r3 = await deliverCardActionProvenance(input, {
      ipcPort: 1, sessionId: 's', localStore: local3,
      postIpc: vi.fn(async () => new Response('not found', { status: 404 })),
    });
    expect(r3.via).toBe('local');
    expect(local3.get('om_card_1')).toBeDefined();
  });

  it('uses the local store directly without IPC configuration', async () => {
    const local = new MemoryCardActionProvenanceStore();
    const outcome = await deliverCardActionProvenance(input, { localStore: local });
    expect(outcome.via).toBe('local');
    expect(local.get('om_card_1')?.source).toBe('cli-send');
  });

  it('skips blank keys and legacy-bridge replays without any write', async () => {
    const local = new MemoryCardActionProvenanceStore();
    const postIpc = vi.fn();
    await expect(deliverCardActionProvenance({ ...input, messageId: '  ' }, { localStore: local, postIpc }))
      .resolves.toMatchObject({ via: 'skipped' });
    await expect(deliverCardActionProvenance(input, {
      ipcPort: 1, sessionId: 's', localStore: local, postIpc, legacyBridge: true,
    })).resolves.toMatchObject({ via: 'skipped' });
    expect(postIpc).not.toHaveBeenCalled();
    expect(local.get('om_card_1')).toBeUndefined();
  });
});
